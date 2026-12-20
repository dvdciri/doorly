export function mobile(value) {
  const number = value.replace(/[\s().-]/g, "").replace(/^07/, "+447").replace(/^447/, "+447");
  if (!/^\+447[1-57-9]\d{8}$/.test(number)) throw Error("Invalid UK mobile");
  return number;
}

export async function recentLead(phone, signal, env = process.env, request = fetch) {
  const db = env.NOTION_DATABASE_ID;
  if (!env.NOTION_TOKEN || !/^[a-f0-9-]{32,36}$/i.test(db || "")) return false;
  const res = await request("https://api.notion.com/v1/databases/" + db + "/query", {
    method: "POST", signal, redirect: "error",
    headers: { Authorization: "Bearer " + env.NOTION_TOKEN, "Notion-Version": "2022-06-28", "Content-Type": "application/json" },
    body: JSON.stringify({ page_size: 2, filter: { or: [phone, phone.slice(1), "0" + phone.slice(3)].map(
      equals => ({ property: "Contact number", rich_text: { equals } })
    ) } }),
  });
  if (!res.ok) return false;
  const { results, has_more } = await res.json();
  if (has_more || results?.length !== 1) return false;
  const row = results[0];
  const age = Date.now() - Date.parse(row.created_time);
  const number = row.properties?.["Contact number"]?.rich_text?.map(t => t.plain_text).join("");
  return !row.archived && !row.in_trash && age >= 0 && age < 7 * 86400000 &&
    !!number && mobile(number) === phone;
}

export async function qualify({ socket, data, input, signal, save, active, collect, verify = recentLead }) {
  const blocked = reason => ({ status: "blocked", reason });
  const phone = mobile(input.phone);
  const jid = phone.slice(1) + "@s.whatsapp.net";
  const text = input.text?.trim();
  if (!text || text.length > 2000) return blocked("Invalid message");
  if (!await verify(phone, signal)) return blocked("Need one matching Notion lead created within seven days.");
  if (data.leadTurns?.[phone]?.pending || data.leadTurns?.[phone]?.closed)
    return blocked("Conversation paused. Review manually.");
  const [match] = await socket.onWhatsApp(jid) || [];
  if (!match?.exists || match.jid !== jid) return blocked("Recipient unavailable");
  const lid = await socket.signalRepository.lidMapping.getLIDForPN(jid);
  if (!/^\d+@lid$/.test(lid || "")) return blocked("Cannot verify linked chat");
  const log = data.leadTurns ??= {};
  const turn = log[phone] ??= { time: 0 };
  if (Object.values(log).some(t => t !== turn && t.lid === lid))
    return blocked("Another number maps to this chat. Review manually.");
  const history = () => data.messages.filter(m => m.chatId === jid || m.chatId === lid);
  const rows = history();
  if (input.replyTo && turn.lastReply === input.replyTo) return blocked("Already replied.");
  if (rows.some(m => !m.fromMe && /\b(stop|unsubscribe|human|(?:speak|talk) to davide|remove me|do not contact|don['’]?t contact|not interested|no thanks|no thank you|not now|leave me alone|wrong number|opt out|no more|real person|speak to someone|unsubscribe me|not interested|cancel)\b/i.test(m.text))) {
    turn.closed = true;
    await save();
    return blocked("Opt-out or human handoff. No more automatic messages.");
  }
  const last = rows[0];
  if (last && !last.fromMe && /^(no|nope|nah)[.! ]*$/i.test(last.text.trim())) {
    turn.closed = true;
    await save();
    return blocked("Declined. Hand off to Davide.");
  }
  if (!input.replyTo) {
    if (rows.length || turn.time || input.replyTo) return blocked("Existing conversation. Review manually.");
  } else {
    if (!turn.time || !last?.text || last.fromMe || last.id !== input.replyTo ||
        last.time <= turn.time || last.time > Date.now() || Date.now() - last.time > 86400000 ||
        rows[1]?.time === last.time || turn.lid !== lid)
      return blocked("Need a new, unambiguous reply to the previous message.");
  }
  Object.assign(turn, { pending: true, lid, time: Date.now() });
  turn.lastReply = input.replyTo;
  await save(); // Persist before network submission, under the session lock.
  signal.throwIfAborted();
  if (!active() || history()[0]?.id !== last?.id) return blocked("Conversation changed. Review manually.");
  const sent = await socket.sendMessage(jid, { text });
  if (!sent?.key?.id) throw Error("Uncertain submission");
  turn.pending = false;
  turn.closed = input.finish === true;
  collect([sent]);
  await save();
  return { status: "submitted", text, chatId: lid, phoneChatId: jid, closed: turn.closed };
}

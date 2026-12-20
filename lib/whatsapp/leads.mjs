// One question per inbound turn. No user-supplied outbound text or destination JIDs.
export const questions = {
  introduce: "Hi, I’m Vesper, Doorly Properties’ AI assistant. Thanks for your property enquiry. Is it OK to ask a few questions here? Reply STOP to opt out or HUMAN to speak with Davide.",
  location: "Thanks. What’s the property’s postcode or general area?",
  property: "What type of property is it and how many bedrooms does it have?",
  condition: "How would you describe its current condition and any work needed?",
  occupancy: "Is it currently vacant, owner-occupied or rented out?",
  timing: "When would you ideally like to sell?",
  price: "Do you have an asking price in mind? It’s fine if you’re unsure.",
  finish: "Thank you. I’ll leave this with Davide to review. No offer has been made.",
};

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

export async function qualify({ socket, data, input, signal, save, active, verify = recentLead }) {
  const blocked = reason => ({ status: "blocked", reason });
  const phone = mobile(input.phone);
  const jid = phone.slice(1) + "@s.whatsapp.net";
  if (!Object.hasOwn(questions, input.question)) return blocked("Unknown question");
  if (!await verify(phone, signal)) return blocked("Need one matching Notion lead created within seven days.");
  if (data.leadTurns?.[phone]?.pending || data.leadTurns?.[phone]?.closed)
    return blocked("Conversation paused. Review manually.");
  const [match] = await socket.onWhatsApp(jid) || [];
  if (!match?.exists || match.jid !== jid) return blocked("Recipient unavailable");
  const lid = await socket.signalRepository.lidMapping.getLIDForPN(jid);
  if (!/^\d+@lid$/.test(lid || "")) return blocked("Cannot verify linked chat");
  const log = data.leadTurns ??= {};
  const turn = log[phone] ??= { asked: [], time: 0 };
  if (Object.values(log).some(t => t !== turn && t.lid === lid))
    return blocked("Another number maps to this chat. Review manually.");
  const history = () => data.messages.filter(m => m.chatId === jid || m.chatId === lid);
  const rows = history();
  if (turn.asked.includes(input.question))
    return blocked("Question already sent.");
  if (rows.some(m => !m.fromMe && /\b(stop|unsubscribe|human|davide|remove me|do not contact|don['’]?t contact|not interested|no thanks|no thank you|not now|leave me alone|wrong number|opt out|no more|real person|speak to someone|unsubscribe me|not interested|cancel)\b/i.test(m.text))) {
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
  if (input.question === "introduce") {
    if (rows.length || turn.time || input.replyTo) return blocked("Existing conversation. Review manually.");
  } else {
    if (!turn.time || !last?.text || last.fromMe || last.id !== input.replyTo ||
        last.time <= turn.time || last.time > Date.now() || Date.now() - last.time > 86400000 ||
        rows[1]?.time === last.time || turn.lid !== lid)
      return blocked("Need a new, unambiguous reply to the previous question.");
    if (turn.asked.length === 1 && !/^(yes|yeah|sure|ok|okay|yep|go ahead|of course|please do)( please)?[!. ]*$/i.test(last.text.trim())) {
      turn.closed = true;
      await save();
      return blocked("No clear agreement. Hand off to Davide.");
    }
  }
  const text = questions[input.question];
  Object.assign(turn, { pending: true, lid, time: Date.now() });
  turn.asked.push(input.question);
  await save(); // Persist before network submission, under the session lock.
  signal.throwIfAborted();
  if (!active() || history()[0]?.id !== last?.id) return blocked("Conversation changed. Review manually.");
  const sent = await socket.sendMessage(jid, { text });
  if (!sent?.key?.id) throw Error("Uncertain submission");
  turn.pending = false;
  turn.closed = input.question === "finish";
  await save();
  return { status: "submitted", text, chatId: lid, phoneChatId: jid, question: input.question, asked: turn.asked, closed: turn.closed };
}

export function page(nonce) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Doorly · WhatsApp</title>
<style nonce="${nonce}">
body{font:16px/1.55 system-ui;color:#133337;background:#eff5f4;margin:0}
main{max-width:600px;margin:5vh auto;background:white;padding:5%;border-radius:18px}
small{color:#00685e;letter-spacing:.15em;font-weight:bold}h1{margin:.25em 0}
input,button{font:inherit;border-radius:8px;padding:.65em;border:1px solid #88b2af}
input{display:block;width:100%;box-sizing:border-box;margin:.4em 0 1em}
button{cursor:pointer;background:white;color:#07524d;margin:0 .25em .5em 0}
#groups{color:white;background:#07524d}button:disabled{opacity:.55}
img{max-width:100%}li{overflow-wrap:anywhere;border-bottom:1px solid #dae8e7;padding:.5em}
</style><main><small>DOORLY / PRIVATE</small><h1>WhatsApp groups</h1>
<p>This unofficial connection links your personal account as a device with access to private chats. WhatsApp may restrict your account. This page only displays group names.</p>
<label>Owner key<input id="owner" type="password" autocomplete="off" maxlength="64"></label>
<button id="groups">Load groups</button><button id="pair">Pair phone</button>
<button id="forget">Forget link</button>
<p id="status" role="status">Pair once, then load groups on demand.</p>
<img id="qr" hidden alt="Private WhatsApp pairing code"><ol></ol></main>
<script nonce="${nonce}">
const el = id => document.getElementById(id)
const labels = {
  connecting:'Connecting…', loading:'Loading groups…', reconnecting:'Reconnecting…',
  scan:'On your phone open WhatsApp → Linked devices → Link a device. Scan here. Keep this code private.',
  already:'Already paired. Choose Load groups.', unlinked:'Pair your phone first.',
  expired:'Check Linked devices on your phone. Remove the old link, forget it here and pair again.',
  forgotten:'Local link cleared. Remove the device in WhatsApp on your phone too.',
  busy:'Another session is active. Try again shortly.',
  failed:'Connection failed or timed out. Try Load groups before pairing again.',
  login:'Sign in to the Back Office again, then reopen WhatsApp.',
  invalid:'Enter just the 64 hexadecimal characters from the Doorly WhatsApp Owner Key.',
  denied:'Request denied. Check that you used the owner key (WHATSAPP_SETUP_SECRET) and reload this page.'
}
function render(data) {
  el('qr').hidden = !data.qr
  if(data.qr) el('qr').src = data.qr
  else el('qr').removeAttribute('src')
  el('status').textContent = data.groups ? data.groups.length + ' groups' : labels[data.status]
  document.querySelector('ol').replaceChildren(...(data.groups || []).map(name => {
    const li = document.createElement('li')
    li.textContent = name
    return li
  }))
}
const buttons = Array.from(document.querySelectorAll('button'))
buttons.forEach(button => button.onclick = async () => {
  if(button.id === 'forget' && !confirm('Remove the linked device from WhatsApp on your phone first. Clear the saved session here?')) return
  const key = el('owner').value.trim()
  el('owner').value = ''
  if (!/^[a-f0-9]{64}$/i.test(key)) return render({status:'invalid'})
  buttons.forEach(b => b.disabled = true)
  render({status:'connecting'})
  try {
    const response = await fetch(location.pathname,{method:'POST',redirect:'error',
      headers:{'x-doorly-owner':key,'x-doorly-action':button.id}})
    if(!response.ok) return render({status:response.status === 401 ? 'login' : response.status === 403 ? 'denied' : 'failed'})
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    while(true){
      const {done,value} = await reader.read()
      if(done) break
      const lines = (buffer + value).split('\\n')
      buffer = lines.pop()
      for(const line of lines) render(JSON.parse(line))
    }
  } catch { render({status:'failed'}) }
  finally {
    el('qr').hidden = true
    el('qr').removeAttribute('src')
    buttons.forEach(b => b.disabled = false)
  }
})
</script></html>`
}

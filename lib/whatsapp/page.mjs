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
textarea{width:100%;font:inherit;min-height:6em;box-sizing:border-box;padding:.75em}
article{border-top:1px solid #dae8e7;padding:1em 0;overflow-wrap:anywhere}
pre{font:inherit;white-space:pre-wrap;overflow-wrap:anywhere;background:#eff5f4;padding:1em}
#approve,#sync{background:#07524d;color:white}summary{cursor:pointer}a{color:#07524d}
</style><main><a href="/backoffice">← Back Office</a><h1>WhatsApp</h1>
<p>This unofficial linked device can access personal chats and may cause account restrictions. Sync caches up to 1,000 recent messages from the last 30 days in your encrypted session. Older history may be incomplete.</p>
<label>Owner key<input id="owner" type="password" autocomplete="off" maxlength="64"></label>
<p>Enter once per page. Reload to clear it.</p>
<section id="reviewPanel" hidden><button id="review">Review draft</button></section>
<label>Contact, group or message<input id="query" type="search" maxlength="120"></label>
<button id="sync">Sync &amp; find chats</button><button id="search">Sync &amp; search messages</button>
<details><summary>Linked device</summary>
<button id="groups">Load groups</button><button id="pair">Pair phone</button><button id="forget">Forget link</button></details>
<p id="status" role="status">Sync to check for new messages.</p>
<img id="qr" hidden alt="Private WhatsApp pairing code"><section id="result"></section></main>
<script nonce="${nonce}">
const el=id=>document.getElementById(id)
const result=el('result')
let owner='',busy=false
const labels={
 connecting:'Connecting…',loading:'Loading…',reconnecting:'Reconnecting…',
 scan:'In WhatsApp open Linked devices → Link a device and scan this private code.',
 already:'Already linked. Choose Sync & find chats.',unlinked:'Pair your phone first.',
 expired:'Device disconnected. Check Linked devices before pairing again.',
 forgotten:'Session and cached inbox cleared. Remove the device in WhatsApp too.',
 busy:'Another connection is active. Try again shortly.',
 failed:'Request failed. Check the device, download or search selection.',
 denied:'Check the owner key and reload.',login:'Sign in to Back Office again.',
 missing:'Draft unavailable or expired. Prepare another draft if needed.',
 unknown:'Send outcome uncertain. Check WhatsApp on your phone before preparing another draft.',
 submitted:'Submitted to WhatsApp. Delivery is unconfirmed.'
}
function add(parent,tag,text){
 const node=document.createElement(tag)
 node.textContent=text
 parent.append(node)
 return node
}
function button(parent,label,fn){
 const node=add(parent,'button',label)
 node.onclick=fn
 return node
}
function render(data,action,input){
 el('qr').hidden=!data.qr
 if(data.qr) el('qr').src=data.qr
 else el('qr').removeAttribute('src')
 el('status').textContent=labels[data.status]||''
 if(data.status==='connecting'||data.status==='loading')return
 if(data.file){
   const link=document.createElement('a')
   link.href='data:'+data.file.type+';base64,'+data.file.base64
   link.download='whatsapp.'+data.file.type.split('/')[1]
   link.click()
   return
 }
 if(data.status==='denied')owner=''
 if(labels[data.status] && data.status!=='submitted')return
 result.replaceChildren()
 if(data.groups){
   el('status').textContent=data.groups.length+' groups'
   const ol=add(result,'ol','')
   data.groups.forEach(name=>add(ol,'li',name))
 }
 const freshness=(data.warning?' · '+data.warning:'')+' · Last successful sync: '+(data.syncedAt?new Date(data.syncedAt).toLocaleString():'unavailable')
 if(data.chats){
   el('status').textContent=data.chats.length+' chats on this page · '+data.cachedMessages+' cached messages'+freshness
   for(const c of data.chats){
     const row=add(result,'article','')
     add(row,'strong',c.name)
     add(row,'p',(c.group?'Group · ':'Individual · ')+c.id)
     button(row,'Read',()=>call('search',{chatId:c.id}))
     button(row,'Write',()=>{
       result.replaceChildren()
       add(result,'h2',c.name)
       add(result,'p',c.id)
       const text=add(result,'textarea','')
       text.maxLength=3000
       button(result,'Preview message',()=>{if(text.value.trim())call('draft',{chatId:c.id,text:text.value})})
     })
   }
 }
 if(data.messages){
   el('status').textContent=data.messages.length+' messages on this page · '+data.coverage+freshness
   if(input.chatId && data.messages.length)button(result,'Request older messages',()=>call('older',{chatId:input.chatId}))
   for(const m of data.messages){
     const row=add(result,'article','')
     add(row,'strong',m.chat+' · '+m.sender)
     add(row,'p',new Date(m.time).toLocaleString())
     if(m.text)add(row,'pre',m.text)
     if(m.attachment?.available)button(row,'Download '+m.attachment.name,()=>call('file',{id:m.id}))
     else if(m.attachment)add(row,'p',m.attachment.name+' · unavailable')
   }
 }
 if(data.nextOffset!=null)button(result,'Next page',()=>call(action==='older'?'search':action,{...input,offset:data.nextOffset}))
 if(data.draft){
   const d=data.draft
   add(result,'h2',d.chat.name)
   add(result,'p',(d.chat.group?'Group · ':'Individual · ')+d.chat.id)
   add(result,'pre',d.text)
   if(d.status!=='pending'){el('status').textContent=labels[d.status];return}
   add(result,'p','Expires '+new Date(d.expires).toLocaleTimeString())
   button(result,'Confirm and send',()=>{
     if(confirm('Send this exact message to '+d.chat.name+' ('+d.chat.id+')?\\n\\n'+d.text))call('approve',{id:d.id})
   }).id='approve'
 }
}
async function call(action,input={}){
 if(busy)return
 owner=el('owner').value.trim()||owner
 el('owner').value=''
 if(!/^[a-f0-9]{64}$/i.test(owner)){el('status').textContent='Enter the 64-character hexadecimal owner key.';return}
 busy=true
 document.querySelectorAll('button').forEach(b=>b.disabled=true)
 if(action==='approve')result.replaceChildren()
 render({status:'connecting'})
 try{
   const res=await fetch(location.pathname,{method:'POST',redirect:'error',headers:{
    'x-doorly-owner':owner,'x-doorly-action':action,'Content-Type':'application/json'},body:JSON.stringify(input)})
   if(!res.ok)return render({status:res.status===401?'login':res.status===403?'denied':'failed'})
   const reader=res.body.pipeThrough(new TextDecoderStream()).getReader()
   let buffer='',complete=false
   while(true){
     const {done,value}=await reader.read()
     if(done)break
     const lines=(buffer+value).split('\\n')
     buffer=lines.pop()
     for(const line of lines){
       const data=JSON.parse(line)
       render(data,action,input)
       complete=!['connecting','loading','scan','reconnecting'].includes(data.status)
     }
   }
   if(!complete)throw Error()
 }catch{render({status:action==='approve'?'unknown':'failed'})}
 finally{
   busy=false
   el('qr').hidden=true
   el('qr').removeAttribute('src')
   document.querySelectorAll('button').forEach(b=>b.disabled=false)
 }
}
for(const action of ['groups','pair','forget','sync','search','review']){
 el(action).onclick=()=>{
   if(action==='forget'&&!confirm('Clear the saved session, cached messages and drafts? Unlink on your phone too.'))return
   call(action,action==='review'?{id:location.hash.slice(1)}:['sync','search'].includes(action)?{query:el('query').value}:{})
 }
}
function showReview(){el('reviewPanel').hidden=!location.hash}
showReview()
window.onhashchange=showReview
window.onpagehide=()=>{owner='';el('owner').value='';result.replaceChildren();el('qr').removeAttribute('src')}
</script></html>`
}

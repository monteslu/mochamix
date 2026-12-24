// Create a local listening page. Keep audio, titles and notes on the listener's machine.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.argv[2];
const data = JSON.parse(readFileSync(join(dir, 'set.json'), 'utf8'));
const tracks = JSON.stringify(data.log).replaceAll('<', '\\u003c');
writeFileSync(
  join(dir, 'Listen.html'),
  `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Club set · Listening notes</title>
<style>
*{box-sizing:border-box}body{margin:auto;max-width:980px;padding:0 5vw 5rem;background:#121319;color:#f4efe5;font:16px/1.45 system-ui}
header{position:sticky;top:0;background:#121319f8;padding:1.3rem 0 .9rem;border-bottom:1px solid #40424b}
small,time{color:#ffc36e;letter-spacing:.08em;font-weight:600}h1{margin:.1rem 0 .8rem;letter-spacing:-.04em;font-size:clamp(24px,4vw,42px)}
h2{margin:0;font-size:1.2rem}audio{width:100%;height:44px}p{color:#c1bec9;margin:.4rem 0}
article{padding:1.4rem 1rem;border-bottom:1px solid #353640;border-left:3px solid transparent}
article.live{background:#23232c;border-left-color:#f4b064}
button,textarea{background:#272831;color:inherit;border:1px solid #454650;font:inherit;border-radius:7px;padding:.5rem .75rem;margin:.25rem .25rem .25rem 0}
button{cursor:pointer;font-size:.89rem}button:hover,button[aria-pressed=true]{background:#ffcf85;color:#20190c}
button.go{color:#91e2d7;background:#173333}button:focus-visible,textarea:focus-visible{outline:2px solid white}
textarea{display:block;width:100%;min-height:3rem;resize:vertical}time{font-variant-numeric:tabular-nums}section{display:flex;gap:.8rem;align-items:baseline;flex-wrap:wrap}
</style>
<header><small>CHEERION &nbsp; / &nbsp; MOCHAMIX &nbsp; · &nbsp; PRIVATE</small>
<h1>Club set <span id="clock"></span></h1><audio controls preload="metadata" src="Club%20set.mp3"></audio></header>
<p>Jump to a blend or play the eight bars around a drop. Notes stay in this browser. Export a copy to share your feedback.</p>
<button id="save">Export notes</button> <span id="notice" role="status"></span>
<main></main>
<script>
const tracks=${tracks}
const audio=document.querySelector('audio'),main=document.querySelector('main')
const key='club:'+location.pathname
let notes={},end=Infinity
try{notes=JSON.parse(localStorage.getItem(key)||'{}')}catch{}
function store(){
try{localStorage.setItem(key,JSON.stringify(notes));notice.textContent='Saved locally'}catch{notice.textContent='Use Export notes to keep your feedback.'}
}
const stamp=s=>Math.floor(s/60)+':'+String(Math.floor(s%60)).padStart(2,'0')
function el(parent,tag,label){
 const item=document.createElement(tag);item.textContent=label;parent.append(item);return item
}
function jump(start,until=Infinity){
 end=until;audio.currentTime=Math.max(0,start);audio.play().catch(()=>notice.textContent='Open this page beside Club set.mp3.')
}
for(const [i,t] of tracks.entries()){
 const row=el(main,'article',''),head=el(row,'section','')
 el(head,'time',stamp(t.start))
 el(head,'h2',t.title)
 el(row,'p',[t.artist,t.bpm+' BPM',i?t.mode+' · '+t.bars+' bars':'Opener'].filter(Boolean).join('  /  '))
 const entry=el(row,'button',i?'Play transition':'Play opener');entry.className='go'
 entry.onclick=()=>jump(t.start-(i?3:0))
 const drop=el(row,'button','Compare build and drop');drop.className='go'
 drop.onclick=()=>jump(t.drop-960/t.bpm,t.drop+960/t.bpm)
 const n=notes[i]??={title:t.title,at:t.start,votes:[],text:''}
 const options=el(row,'div','')
 for(const label of ['Keep','More funky','Too repetitive','Keep bassline','Bigger drop','Rework blend']){
 const b=el(options,'button',label)
 const draw=()=>b.setAttribute('aria-pressed',String(n.votes.includes(label)))
 draw();b.onclick=()=>{n.votes=n.votes.includes(label)?n.votes.filter(v=>v!==label):n.votes.concat(label);draw();store()}
 }
 const text=el(row,'textarea','');text.rows=1;text.placeholder='Notes for this track';text.setAttribute('aria-label','Notes for '+t.title);text.value=n.text
 text.oninput=()=>{n.text=text.value;store()}
}
audio.addEventListener('timeupdate',()=>{
 if(audio.currentTime>=end){end=Infinity;audio.pause()}
 const current=tracks.findLastIndex(t=>t.start<=audio.currentTime)
 Array.from(main.children).forEach((r,i)=>r.classList.toggle('live',i===current))
})
audio.addEventListener('loadedmetadata',()=>clock.textContent=stamp(Math.round(audio.duration)))
save.onclick=()=>{
const link=document.createElement('a');link.href=URL.createObjectURL(new Blob([JSON.stringify(Object.values(notes),null,2)],{type:'application/json'}))
link.download='Club notes.json';link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000)
}
</script></html>`,
);

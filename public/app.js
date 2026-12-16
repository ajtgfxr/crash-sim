const $ = s => document.querySelector(s);
const state = { user:null, round:null, lastRound:null, poll:null, toastTimer:null, lastLossRound:null };
const fmt = n => Number(n || 0).toLocaleString('en-US');
const fmtCredits = n => Number(n || 0).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:3});
const money = n => `${fmtCredits(n)} CR`;
const audio = window.crashAudio;
async function api(url, options={}) {
  const response = await fetch(url,{credentials:'same-origin',headers:{'Content-Type':'application/json',...(options.headers||{})},...options});
  const data = await response.json().catch(()=>({error:'Unexpected server response'}));
  if(!response.ok) throw new Error(data.error||`Request failed (${response.status})`);
  return data;
}
function toast(message,error=false){const el=$('#toast');el.textContent=message;el.classList.toggle('error',error);el.classList.add('show');clearTimeout(state.toastTimer);state.toastTimer=setTimeout(()=>el.classList.remove('show'),2800);}
function openModal(id){$('#'+id).classList.remove('hidden');}
function closeModal(id){$('#'+id).classList.add('hidden');}
function updateAuthUI(){
  const signed=!!state.user;
  $('#authOpen').classList.toggle('hidden',signed);$('#logoutBtn').classList.toggle('hidden',!signed);
  $('#profileName').textContent=signed?state.user.username:'Guest pilot';
  $('#adminLink').classList.toggle('hidden',!signed||state.user.role!=='admin');
  $('#balance').innerHTML=signed?`${fmtCredits(state.user.credits)} <small>CR</small>`:'Sign in';
  $('#sideBalance').textContent=signed?money(state.user.credits):'—';
  $('#betBtn').disabled=!signed||!state.round||state.round.state!=='BETTING'||!!(state.round.bets||[]).find(b=>b.isMe&&b.status==='ACTIVE');
  $('#controlNote').textContent=signed?'Choose a stake before betting closes. These points have no monetary value.':'Sign in to join the next round. Demo credits have no monetary value.';
}
function setAuthMode(mode){document.querySelectorAll('[data-auth-tab]').forEach(b=>b.classList.toggle('selected',b.dataset.authTab===mode));$('#authTitle').textContent=mode==='login'?'Welcome aboard.':'Create your pilot profile.';$('#authSubmit').innerHTML=mode==='login'?'SIGN IN <b>↗</b>':'CREATE PROFILE <b>↗</b>';$('#password').autocomplete=mode==='login'?'current-password':'new-password';$('#password').minLength=mode==='login'?1:10;$('#authMessage').textContent='';}
async function refreshMe(){const data=await api('/api/auth/me');state.user=data.user;updateAuthUI();if(state.user)await refreshAccount();}
async function refreshAccount(){
  if(!state.user)return;
  try{const data=await api('/api/account/summary');state.user.credits=data.user.credits;$('#balance').innerHTML=`${fmtCredits(data.user.credits)} <small>CR</small>`;$('#sideBalance').textContent=money(data.user.credits);$('#played').textContent=fmt(data.stats.rounds||0);$('#wins').textContent=fmt(data.stats.wins||0);}catch(_){}
}
function renderRound(r){
  const previous=state.round;
  state.round=r;
  if(!previous||previous.state!==r.state)audio?.phase(r.state);
  if(r.state==='FLYING'){audio?.multiplier(Number(r.multiplier));}
  if(r.state==='BETTING')audio?.countdown(Math.max(0,(r.bettingEndsAt-Date.now())/1000));
  $('#roundCode').textContent=r.code||'—';
  const chip=$('#phaseChip');chip.className='phase-chip '+(r.state==='FLYING'?'flying':(r.state==='CRASHED'||r.state==='STOPPED')?'crashed':'');
  chip.innerHTML=`<span></span> ${r.state==='STOPPED'?'PAUSED':r.state}`;
  const m=r.state==='FLYING'?r.multiplier:(r.state==='CRASHED'||r.state==='STOPPED')?r.crashPoint:1;
  $('#multiplier').innerHTML=`${Number(m||1).toFixed(2)}<span>×</span>`;
  $('#flightLabel').textContent=r.state==='BETTING'?'NEXT FLIGHT IN':r.state==='FLYING'?'CURRENT MULTIPLIER':r.state==='STOPPED'?'SIMULATION PAUSED':r.state==='CRASHED'?'FLIGHT ENDED AT':'NEXT FLIGHT';
  $('#flightSub').textContent=r.state==='BETTING'?`${Math.max(0,Math.ceil((r.bettingEndsAt-Date.now())/1000))} seconds to take-off`:r.state==='FLYING'?'Choose your exit point':r.state==='STOPPED'?'An administrator paused the simulation.':'The flight has ended. Next round loading…';
  $('#risk').textContent=r.state==='FLYING'?(m<1.5?'LOW':m<3?'RISING':m<7?'HIGH':'EXTREME'):'—';
  $('#altitude').textContent=String(Math.min(999,Math.round(Math.log(Math.max(1,m))*100))).padStart(3,'0');
  $('#velocity').textContent=r.state==='FLYING'?(0.14*m).toFixed(1):'0.0';
  const progress=r.state==='FLYING'?Math.min(1,Math.log(Math.max(1,m))/Math.log(25)):0;
  const x=8+progress*70,y=49+progress*105;
  $('#planeWrap').style.left=`${x}%`;$('#planeWrap').style.bottom=`${y}px`;
  $('#trajectory').style.width=`${progress*75}%`;
  if(r.state==='CRASHED'||r.state==='STOPPED'){$('#flightScene').classList.add('crashed');$('#multiplier').style.color='var(--red)';}
  else{$('#flightScene').classList.remove('crashed');$('#multiplier').style.color=r.state==='FLYING'?'var(--cyan)':'var(--text)';}
  const bets=r.bets||[];
  const mine=bets.find(b=>b.isMe);
  if(mine&&mine.status==='LOST'&&r.state==='CRASHED'&&state.lastLossRound!==r.id){state.lastLossRound=r.id;setTimeout(()=>audio?.action('lose'),750);}
  const canCash=!!(mine&&mine.status==='ACTIVE'&&r.state==='FLYING');
  $('#cashoutBtn').classList.toggle('hidden',!canCash);
  $('#cashoutValue').textContent=`${Number(r.multiplier).toFixed(2)}×`;
  $('#betBtn').classList.toggle('hidden',canCash);
  $('#betBtn').disabled=!state.user||r.state!=='BETTING'||!!mine;
  $('#betBtn').innerHTML=mine?'BET PLACED <b>✓</b>':'PLACE DEMO BET <b>↗</b>';
  $('#controlNote').textContent=mine?.status==='CASHED_OUT'?`Exited at ${Number(mine.cashoutMultiplier).toFixed(3)}× — ${money(mine.payout)} returned.`:mine?.status==='LOST'?'This flight ended before you exited.':r.state==='BETTING'?'Betting is open. Place one demo bet for this round.':r.state==='FLYING'?'The multiplier is rising. Cash out before the flight ends.':r.state==='STOPPED'?'The simulator is paused by an administrator.':'Waiting for the next round.';
  $('#manifest').innerHTML=bets.length?bets.map(b=>`<div class="manifest-row"><span>${escapeHtml(b.displayId||'Pilot')}</span><span class="stake-value">${fmtCredits(b.stake)}</span><span class="status ${b.status==='CASHED_OUT'?'win':b.status==='LOST'?'lost':''}">${b.status==='CASHED_OUT'?`${Number(b.cashoutMultiplier).toFixed(2)}×`:b.status}</span></div>`).join(''):'<div class="empty-state">No pilots in this round yet.</div>';
  $('#totalStaked').textContent=money(r.totalBets);$('#totalReturned').textContent=money(r.totalPayouts);
  updateAuthUI();
}
function escapeHtml(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
async function poll(){
  try{const r=await api('/api/game/state');renderRound(r);if(state.lastRound!==r.id){state.lastRound=r.id;loadHistory();}if(state.user)await refreshAccount();}
  catch(e){$('#phaseChip').textContent='RECONNECTING';}
}
async function loadHistory(){
  try{const data=await api('/api/game/history');const rows=data.rounds||[];
    $('#historyList').innerHTML=rows.length?rows.slice(0,8).map(r=>`<div class="history-item"><span>${escapeHtml(r.code)}</span><b class="${r.crashPoint>=3?'high':r.crashPoint>=1.7?'mid':''}">${Number(r.crashPoint).toFixed(2)}×</b></div>`).join(''):'<div class="empty-state">No completed rounds yet.</div>';
    $('#recentMultipliers').innerHTML=rows.slice(0,9).map(r=>`<span class="mult-tag ${r.crashPoint>=3?'high':r.crashPoint<1.5?'low':''}">${Number(r.crashPoint).toFixed(2)}×</span>`).join('')||'<span class="muted">No results yet</span>';
  }catch(_){}
}
async function submitAuth(e){
  e.preventDefault();const username=$('#username').value.trim(),password=$('#password').value;
  $('#authSubmit').disabled=true;$('#authMessage').textContent='';
  try{const endpoint=document.querySelector('[data-auth-tab].selected').dataset.authTab==='login'?'/api/auth/login':'/api/auth/register';const data=await api(endpoint,{method:'POST',body:JSON.stringify({username,password})});state.user=data.user;closeModal('auth');updateAuthUI();await refreshAccount();audio?.action('click');toast('Welcome to the demo simulation.');}
  catch(err){$('#authMessage').textContent=err.message;}
  finally{$('#authSubmit').disabled=false;}
}
async function placeBet(){
  const stake=Number($('#stake').value),auto=$('#autoCashout').value;
  $('#betBtn').disabled=true;
  try{const data=await api('/api/game/bet',{method:'POST',body:JSON.stringify({stake,autoCashout:auto})});state.user.credits=data.user.credits;renderRound(data.state);await refreshAccount();audio?.action('bet');toast('Demo bet placed. Good luck.');}
  catch(e){toast(e.message,true);$('#betBtn').disabled=false;}
}
async function cashout(){
  $('#cashoutBtn').disabled=true;
  try{const data=await api('/api/game/cashout',{method:'POST',body:'{}'});state.user.credits=data.balance;renderRound(data.state);await refreshAccount();audio?.action('cashout');toast(`Exited at ${Number(data.multiplier).toFixed(3)}× · ${money(data.payout)} returned.`);}
  catch(e){toast(e.message,true);}
  finally{$('#cashoutBtn').disabled=false;}
}
async function showAccount(){
  if(!state.user){openModal('auth');return;}
  openModal('account');$('#accountDetails').textContent='Loading account details…';
  try{const data=await api('/api/account/summary');const entries=data.ledger.map(x=>`<tr><td>${escapeHtml(x.reason.replaceAll('_',' '))}</td><td>${x.amount>0?'+':''}${fmtCredits(x.amount)} CR</td></tr>`).join('');
    $('#accountDetails').innerHTML=`<p><b>${escapeHtml(data.user.username)}</b> · Member since ${escapeHtml(data.user.created_at)}</p><p>Rounds: ${fmt(data.stats.rounds||0)} &nbsp; Successful exits: ${fmt(data.stats.wins||0)}</p><h3>Demo credit activity</h3><table>${entries||'<tr><td>No activity yet</td></tr>'}</table>`;
  }catch(e){$('#accountDetails').textContent=e.message;}
}
function updateAudioButtons(){const on=audio?.enabled!==false;$('#soundToggle').textContent=on?'SOUND ON':'SOUND OFF';$('#soundToggle').setAttribute('aria-pressed',String(on));}
function updateMotionButton(){const on=document.documentElement.classList.contains('reduced-motion');$('#motionToggle').textContent=on?'REDUCED MOTION ON':'REDUCED MOTION OFF';$('#motionToggle').setAttribute('aria-pressed',String(on));}
$('#authOpen').addEventListener('click',()=>{setAuthMode('login');openModal('auth');});
$('#logoutBtn').addEventListener('click',async()=>{try{await api('/api/auth/logout',{method:'POST',body:'{}'});state.user=null;updateAuthUI();toast('Signed out.');}catch(e){toast(e.message,true);}});
$('#authForm').addEventListener('submit',submitAuth);
document.querySelectorAll('[data-auth-tab]').forEach(b=>b.addEventListener('click',()=>setAuthMode(b.dataset.authTab)));
document.querySelectorAll('[data-close]').forEach(b=>b.addEventListener('click',()=>closeModal(b.dataset.close)));
$('#betBtn').addEventListener('click',placeBet);$('#cashoutBtn').addEventListener('click',cashout);$('#accountBtn').addEventListener('click',showAccount);
$('#stakeDown').addEventListener('click',()=>$('#stake').value=Math.max(5,Math.round((Number($('#stake').value||5)-1)*1000)/1000));
$('#stakeUp').addEventListener('click',()=>$('#stake').value=Math.min(5000,Math.round((Number($('#stake').value||5)+1)*1000)/1000));
document.querySelectorAll('[data-stake]').forEach(b=>b.addEventListener('click',()=>$('#stake').value=b.dataset.stake));
document.querySelectorAll('[data-auto]').forEach(b=>b.addEventListener('click',()=>$('#autoCashout').value=b.dataset.auto));
$('#mobileMenu').addEventListener('click',()=>document.querySelector('.top-nav').classList.toggle('mobile-visible'));
$('#soundToggle').addEventListener('click',()=>{audio?.setEnabled(!audio.enabled);audio?.unlock();updateAudioButtons();});
$('#motionToggle').addEventListener('click',()=>{const on=!document.documentElement.classList.contains('reduced-motion');document.documentElement.classList.toggle('reduced-motion',on);localStorage.setItem('crashlab.reducedMotion',on?'on':'off');updateMotionButton();});
document.addEventListener('pointerdown',()=>audio?.unlock(),{once:true});
document.addEventListener('keydown',e=>{
  if(e.key.toLowerCase()==='m'&&!e.ctrlKey&&!e.metaKey){audio?.setEnabled(!audio.enabled);updateAudioButtons();return;}
  if(![' ','Enter'].includes(e.key)||e.target.matches('input,textarea,select,button')||!$('#authModal').classList.contains('hidden')||!$('#accountModal').classList.contains('hidden'))return;
  const cash=$('#cashoutBtn');if(!cash.classList.contains('hidden')&&!cash.disabled){e.preventDefault();cashout();}
  else if(!$('#betBtn').classList.contains('hidden')&&!$('#betBtn').disabled){e.preventDefault();placeBet();}
});
if(localStorage.getItem('crashlab.reducedMotion')==='on')document.documentElement.classList.add('reduced-motion');
updateAudioButtons();updateMotionButton();
refreshMe().catch(()=>{});poll();loadHistory();state.poll=setInterval(poll,250);

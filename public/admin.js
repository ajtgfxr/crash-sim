const $=s=>document.querySelector(s);
const fmt=n=>Number(n||0).toLocaleString('en-US');
const money=n=>Number(n||0).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:3});
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let pausedByAdmin=false;
async function api(url,options={}){const r=await fetch(url,{credentials:'same-origin',headers:{'Content-Type':'application/json'},...options});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||'Request failed');return d;}
function toast(s){$('#toast').textContent=s;$('#toast').classList.add('show');setTimeout(()=>$('#toast').classList.remove('show'),2500);}
function fail(e){$('#adminError').textContent=e.message;$('#adminError').classList.remove('hidden');}
async function loadOverview(){
  const d=await api('/api/admin/overview');
  $('#usersTotal').textContent=fmt(d.users.total);$('#usersActive').textContent=`${fmt(d.users.active||0)} active`;
  $('#roundsTotal').textContent=fmt(d.rounds.total);$('#creditsTotal').textContent=money(d.credits.total);
  $('#reserveTotal').textContent=money(d.reserve);
  $('#integrityState').textContent=d.integrityOk?`${money(d.availableReserve)} liquid · ${money(d.reservedLiability)} committed`:'MISMATCH — review virtual reserve ledger';
  $('#integrityState').classList.toggle('integrity-error',!d.integrityOk);
  $('#adminRounds').innerHTML=d.recent.map(r=>`<div class="history-item"><span>${esc(r.code)}</span><b class="${r.crashPoint>=3?'high':r.crashPoint>=1.7?'mid':''}">${Number(r.crashPoint).toFixed(2)}×</b></div>`).join('')||'<div class="empty-state">No completed rounds</div>';
  pausedByAdmin=!!d.game.pausedByAdmin;
  $('#gameState').textContent=d.game.state;
  $('#gameControlButton').textContent=pausedByAdmin?'RESUME SIMULATOR':'STOP AFTER ROUND';
  $('#gameControlNote').textContent=pausedByAdmin?'New rounds are paused. Resume to start the next flight.':'The current flight and result display will finish before the simulator pauses.';
  $('#gameControlButton').classList.toggle('control-resume',pausedByAdmin);
}
async function loadUsers(){
  const q=encodeURIComponent($('#userSearch').value.trim());const d=await api('/api/admin/users?q='+q);
  $('#userRows').innerHTML=d.users.map(u=>`<tr><td>${esc(u.username)} <span class="muted">#${u.id}</span></td><td>${money(u.credits)} CR</td><td><span class="status-pill ${u.is_active?'':'off'}">${u.is_active?'ACTIVE':'SUSPENDED'}</span></td><td>${esc(u.created_at)}</td><td><button data-credit="${u.id}" data-name="${esc(u.username)}">CREDITS</button><button data-status="${u.id}" data-active="${u.is_active?0:1}">${u.is_active?'SUSPEND':'ACTIVATE'}</button></td></tr>`).join('')||'<tr><td colspan="5">No players found.</td></tr>';
}
async function loadAudit(){const d=await api('/api/admin/audit');$('#auditRows').innerHTML=d.entries.map(x=>`<tr><td>${esc(x.created_at)}</td><td>${esc(x.admin)}</td><td>${esc(x.action)}</td><td>${esc(x.target||'—')}</td><td>${esc(x.details)}</td></tr>`).join('')||'<tr><td colspan="5">No admin actions recorded.</td></tr>';}
$('#userRows').addEventListener('click',async e=>{
  const c=e.target.closest('[data-credit]'),s=e.target.closest('[data-status]');
  if(c){$('#targetId').value=c.dataset.credit;$('#creditTitle').textContent=`Adjust ${c.dataset.name}`;$('#creditForm').reset();$('#targetId').value=c.dataset.credit;$('#creditModal').classList.remove('hidden');}
  if(s){try{await api(`/api/admin/users/${s.dataset.status}/status`,{method:'POST',body:JSON.stringify({active:s.dataset.active==='1'})});await Promise.all([loadUsers(),loadOverview()]);toast('Player status updated');}catch(err){toast(err.message);}}
});
$('#creditForm').addEventListener('submit',async e=>{
  e.preventDefault();
  try{await api(`/api/admin/users/${$('#targetId').value}/credits`,{method:'POST',body:JSON.stringify({amount:Number($('#creditAmount').value),reason:$('#creditReason').value})});$('#creditModal').classList.add('hidden');await Promise.all([loadUsers(),loadOverview(),loadAudit()]);toast('Demo credits adjusted and logged');}
  catch(err){$('#creditMessage').textContent=err.message;}
});
document.querySelectorAll('[data-close]').forEach(x=>x.addEventListener('click',()=>$('#creditModal').classList.add('hidden')));
$('#userSearch').addEventListener('input',()=>{clearTimeout(window.searchTimer);window.searchTimer=setTimeout(()=>loadUsers().catch(fail),250);});
$('#adminLogout').addEventListener('click',async()=>{try{await api('/api/auth/logout',{method:'POST',body:'{}'});location.href='/';}catch(e){toast(e.message);}});
$('#gameControlButton').addEventListener('click',async()=>{
  $('#gameControlButton').disabled=true;
  try{const next=!pausedByAdmin;await api('/api/admin/game/pause',{method:'POST',body:JSON.stringify({paused:next})});await loadOverview();toast(next?'Simulation will pause after this round.':'Simulation resumed.');}
  catch(e){toast(e.message);}
  finally{$('#gameControlButton').disabled=false;}
});
(async()=>{try{const me=await api('/api/auth/me');if(!me.user||me.user.role!=='admin'){location.href='/';return;}await Promise.all([loadOverview(),loadUsers(),loadAudit()]);}catch(e){fail(e);}})();

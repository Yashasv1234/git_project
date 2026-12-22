/* Data layer: same API in Supabase mode and Local Demo Mode */
(() => {
const SUPABASE_URL = 'YOUR_SUPABASE_URL';
const SUPABASE_ANON_KEY = 'YOUR_SUPABASE_ANON_KEY';
const isDemo = !SUPABASE_URL.startsWith('https://');
const PUBLIC = 'id,token_number,day,department_id,priority_level,status,counter_number,is_on_site,eta_mins,recall_count,created_at,called_at,completed_at';
const RANK = {emergency:0, senior:1, pregnant_child:1, general:2};
const today = () => new Date().toLocaleDateString('en-CA', {timeZone:'Asia/Kolkata'});
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2,10);
const listeners = [];
const emit = () => listeners.forEach(fn => fn());
let sb = null, role = null;

/* ---------- demo storage ---------- */
const KEY = 'hc_db';
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('hc_sync') : null;
function seed(){
  const dep = (id,code,name,icon,avg,n) => ({id,code,name,icon,avg_mins_per_patient:avg,active_counters:n,is_paused:false});
  const db = {
    config:{id:1,camp_name:'Gram Arogya Health Camp',camp_lat:15.3647,camp_lng:75.124,ticker_text:'Welcome. Please keep your token ready.',broadcast_message:'',is_camp_open:true},
    departments:[dep(1,'GEN','General Medicine','stethoscope',6,2),dep(2,'EYE','Eye Care','eye',8,1),dep(3,'DEN','Dental','smile',10,1),dep(4,'LAB','Blood Test / Lab','test-tube',5,1),dep(5,'PHA','Pharmacy','pill',3,2)],
    tokens:[], counters:{}, day:today()
  };
  ['Basavva','Ramesh','Fathima','Manju'].forEach((n,i) => addDemo(db,{name:n,age:30+i*10,phone:'',departmentId:i<3?1:2,priority:i===1?'senior':'general'}));
  return db;
}
function load(){
  let db = null;
  try { db = JSON.parse(localStorage.getItem(KEY)); } catch {}
  if (!db || db.day !== today()) { db = seed(); save(db, false); }
  return db;
}
function save(db, notify=true){
  localStorage.setItem(KEY, JSON.stringify(db));
  if (notify) { channel?.postMessage('changed'); emit(); }
}
function addDemo(db, p){
  const d = db.departments.find(x => x.id === +p.departmentId);
  const n = db.counters[d.id] = (db.counters[d.id] || 0) + 1;
  const t = {id:uid(), secret:uid(), token_number:`${d.code}-${n}`, day:today(), patient_name:p.name, age:p.age, phone:p.phone||null,
    department_id:d.id, priority_level:p.priority||'general', status:'waiting', counter_number:(n-1)%d.active_counters+1,
    distance_km:null, eta_mins:null, is_on_site:!!p.walkin, is_walkin:!!p.walkin, recall_count:0,
    created_at:new Date().toISOString(), called_at:null, completed_at:null};
  db.tokens.push(t);
  return t;
}
const unwrap = ({data,error}) => { if (error) throw error; return data; };
const first = d => Array.isArray(d) ? d[0] || null : d;

const DB = window.DB = {
  isDemo,
  subscribe: fn => listeners.push(fn),
  get role(){ return role; },
  async getConfig(){ return isDemo ? load().config : unwrap(await sb.from('camp_config').select('*').single()); },
  async getDepartments(){ return isDemo ? load().departments : unwrap(await sb.from('departments').select('*').order('id')); },
  async getTokens(){ return isDemo ? load().tokens : unwrap(await sb.from('tokens').select(role?'*':PUBLIC).eq('day',today()).order('created_at')); },
  async createToken(p){
    if (isDemo) {
      const db = load();
      if (!db.config.is_camp_open && !role) throw new Error('Camp is closed');
      const t = addDemo(db,p); save(db); return t;
    }
    const t = first(unwrap(await sb.rpc('create_token',{p_name:p.name,p_age:p.age||null,p_phone:p.phone||'',p_dept:+p.departmentId,p_priority:p.priority||'general',p_walkin:!!p.walkin})));
    emit(); return t;
  },
  async findToken(q){
    q = q.trim();
    if (!isDemo) return first(unwrap(await sb.rpc('find_token',{p_query:q})));
    return [...load().tokens].reverse().find(t => t.phone===q || t.token_number.toUpperCase()===q.toUpperCase()) || null;
  },
  async update(table, id, patch){ // table: 'tokens' | 'departments' | 'camp_config'
    if (isDemo) {
      const db = load();
      const row = table==='camp_config' ? db.config : db[table].find(r => r.id===id);
      Object.assign(row, patch); save(db); return;
    }
    const rows = unwrap(await sb.from(table).update(patch).eq('id',id).select('id'));
    if (!rows.length) throw new Error('Not permitted or record not found');
    emit();
  },
  async updateArrival(t, a){
    if (!t.secret) return;
    if (isDemo) return DB.update('tokens', t.id, a);
    unwrap(await sb.rpc('update_arrival',{p_id:t.id,p_secret:t.secret,p_distance:a.distance_km,p_eta:a.eta_mins,p_on_site:a.is_on_site}));
  },
  async signIn(email, password, demoRole='admin'){
    if (isDemo) { role = demoRole; sessionStorage.setItem('hc_role',role); return role; }
    unwrap(await sb.auth.signInWithPassword({email,password}));
    role = unwrap(await sb.rpc('my_role'));
    if (!role) { await sb.auth.signOut(); throw new Error('This account has no staff role'); }
    return role;
  },
  async signOut(){ role = null; sessionStorage.removeItem('hc_role'); if (sb) await sb.auth.signOut(); },
  sortQueue: list => [...list].sort((a,b) => RANK[a.priority_level]-RANK[b.priority_level] || a.created_at.localeCompare(b.created_at)),
  peopleAhead(t, tokens){
    const q = DB.sortQueue(tokens.filter(x => x.department_id===t.department_id && x.status==='waiting'));
    return Math.max(0, q.findIndex(x => x.id===t.id));
  },
  estimateWait(ahead, d){
    const counters = Math.max(1, d.active_counters - (d.is_paused?1:0));
    return Math.ceil(ahead*d.avg_mins_per_patient/counters) + (d.is_paused && d.active_counters<2 ? 15 : 0);
  },
  crowdLevel: waiting => waiting>15 ? 'high' : waiting>7 ? 'moderate' : 'low'
};

DB.ready = (async () => {
  if (isDemo) {
    role = sessionStorage.getItem('hc_role');
    load();
    if (channel) channel.onmessage = emit;
    else window.addEventListener('storage', e => e.key===KEY && emit());
    const banner = () => document.body.insertAdjacentHTML('afterbegin','<div class="demo-banner" role="status">Running in Local Demo Mode</div>');
    document.body ? banner() : addEventListener('DOMContentLoaded', banner);
    return;
  }
  sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  if ((await sb.auth.getSession()).data.session) role = unwrap(await sb.rpc('my_role'));
  const ch = sb.channel('camp');
  ['camp_config','departments','tokens'].forEach(table => ch.on('postgres_changes',{event:'*',schema:'public',table},emit));
  ch.subscribe();
})();
})();

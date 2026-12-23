import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, lstatSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const sessions = new WeakMap();
const hash = data => createHash('sha256').update(data).digest('hex');
const digest = data => hash(JSON.stringify(data));
const valid = x => typeof x === 'string' && x.trim() !== '';

function privateDir(dir) {
  mkdirSync(dir, {mode:0o700, recursive:true});
  const s = lstatSync(dir);
  if (!s.isDirectory() || s.uid !== process.getuid() || (s.mode & 0o077)) throw Error('unsafe proof directory');
  return dir;
}

function store(admin, record) {
  const root = privateDir(process.env.PI_WEB_PROOF_DIR || join(homedir(), '.pi-web-proofs'));
  const dir = privateDir(join(root, hash(admin)));
  const file = join(dir, 'mp_' + digest(record) + '.json');
  const tmp = join(dir, randomUUID()+'.partial');
  writeFileSync(tmp, JSON.stringify(record), {mode:0o400,flag:'wx',flush:true});
  try { linkSync(tmp,file); } finally { unlinkSync(tmp); }
}

/** @param {string | null} [parent] */
export function registerProofSession(session, admin, parent = null) {
  if (!valid(admin) || !session?.modelRuntime || !valid(session.sessionId)) return;
  const rt = session.modelRuntime;
  let registry = sessions.get(rt);
  if (!registry) {
    registry = new Map();
    const original = rt.streamSimple.bind(rt);
    rt.streamSimple = (model, input, opts = {}) => {
      const slot = registry.get(opts.sessionId);
      const owner = slot?.ref.deref();
      if (!owner || owner.sessionId !== opts.sessionId || model.api !== 'openai-responses') return original(model,input,opts);
      const selected = owner.model;
      const attempts = [];
      const record = {schema:'model_provenance.v1', session_id:opts.sessionId, parent_session_id:slot.parent,
        message_id:randomUUID(), provider:model.provider, selected_model:selected?.id, attempts,
        input_sha256:digest(input), image_sha256:input.messages.flatMap(m => Array.isArray(m.content) ?
          m.content.filter(c=>c.type==='image').map(c=>hash(Buffer.from(c.data,'base64'))) : [])};
      let a;
      function start(model,payload_sha256) { a={model,payload_sha256,events:[]};attempts.push(a); }
      const stream = original(model,input,{...opts,
        async onPayload(payload,...rest) {
          const changed = await opts.onPayload?.(payload,...rest);
          const p = changed ?? payload;
          start(p.model,digest(p));
          return changed;
        },
        onResponse(r,...rest) {
          if (!a || a.http != null) start(a?.model,a?.payload_sha256);
          a.http=r.status;
          a.request_id=r.headers?.get?.('x-request-id') ?? r.headers?.['x-request-id'];
          return opts.onResponse?.(r,...rest);
        },
        onProviderStreamEvent(e,...rest) {
          if (a && ['response.created','response.completed'].includes(e.type)) {
            a.events.push({type:e.type,id:e.response?.id,model:e.response?.model});
          }
          return opts.onProviderStreamEvent?.(e,...rest);
        }});
      Promise.resolve().then(()=>stream.result()).then(r=>{
        const [first,last]=a?.events??[];
        const calls=r.content.filter(c=>c.type==='toolCall');
        const text=r.content.filter(c=>c.type==='text').map(c=>c.text).join('');
        const ok=selected?.provider===model.provider && selected?.id===model.id && r.provider===model.provider &&
          r.model===model.id && a?.http===200 && valid(a.request_id) && a.events.length===2 &&
          attempts.every(t=>t.model===model.id && t.payload_sha256 && t.events.every(e=>e.model===model.id)) &&
          first.type==='response.created' && last.type==='response.completed' && valid(last.id) &&
          first.id===last.id && last.id===r.responseId && (calls.length ? r.stopReason==='toolUse' : r.stopReason==='stop' && valid(text));
        store(slot.admin,{...record,requested_model:a?.model,response_model:last?.model,response_id:last?.id,
          request_id:a?.request_id,output_sha256:hash(text),tool_calls_sha256:digest(calls),tool_call_count:calls.length,
          level:ok?'T2':'T1',status:ok?'verified':'unverified',recorded_at:new Date().toISOString()});
      }).catch(()=>console.warn('[pi-web] provider proof unavailable'));
      return stream;
    };
    sessions.set(rt,registry);
  }
  for(const [id,s] of registry) if(!s.ref.deref()) registry.delete(id);
  registry.set(session.sessionId,{ref:new WeakRef(session),admin,parent});
}

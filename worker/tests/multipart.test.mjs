import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.js'
import { environment, req, count, streamChunks, bytes } from './fixtures.mjs'
async function create(e, key='roms/a', body={}) {
  const r=await worker.fetch(req('/'+key+'?uploads','POST',{size:3,...body},{},true),e)
  assert.equal(r.status,200);return r.json()
}
async function part(e, session, data='abc') {
  const r=await worker.fetch(req('/'+session.key+'?uploadId='+session.uploadId+'&partNumber=1','PUT',data,{'Content-Length':String(bytes(data).length)},true),e)
  assert.equal(r.status,200);return r.json()
}
test('multipart complete preserves bytes, metadata and original success fields',async()=>{
  const e=environment();const s=await create(e,'covers/a.webp',{contentType:'image/webp',contentEncoding:'br',size:3,name:'封面.webp'});assert(s.marker.startsWith('_uploads/v2-'))
  assert.equal(s.partNumberInHeader,true,'新会话声明稳定 URL 分片协议能力')
  const p=await part(e,s)
  const r=await worker.fetch(req('/'+s.key+'?uploadId='+s.uploadId,'POST',{parts:[p],marker:s.marker,size:3},{},true),e)
  assert.equal(r.status,200);const j=await r.json();assert(j.ok);assert(j.markerRemoved);assert.equal(j.size,3)
  assert.equal(new TextDecoder().decode(e.COVERS.objects.get(s.key).data),'abc');assert(!e.COVERS.objects.has(s.marker));assert.equal(e.COVERS.objects.get(s.key).httpMetadata.contentType,'image/webp')
  assert.equal(e.COVERS.objects.get(s.key).httpMetadata.contentEncoding,'br')
})
test('multipart rejects unsupported content encoding before creating a session',async()=>{
  const e=environment();const r=await worker.fetch(req('/roms/a?uploads','POST',{contentEncoding:'deflate',size:3}, {},true),e)
  assert.equal(r.status,400);assert.equal(count(e.ROMS,'createMultipartUpload'),0)
})
test('multipart create requires a size within the configured application limit',async()=>{
  const e=environment();e.MAX_MULTIPART_UPLOAD_MB='1'
  for(const body of [{},{size:0},{size:1.5},{size:1024*1024+1}]){
    const r=await worker.fetch(req('/roms/a?uploads','POST',body,{},true),e)
    assert([400,413].includes(r.status),`reject ${JSON.stringify(body)}`)
  }
  assert.equal(count(e.ROMS,'createMultipartUpload'),0)
})
test('multipart total limit is independent from the per-request PUT limit',async()=>{
  const e=environment();e.MAX_UPLOAD_MB='1'
  const r=await worker.fetch(req('/roms/a?uploads','POST',{size:2*1024*1024,partSize:8*1024*1024},{},true),e)
  assert.equal(r.status,200,'合法的大文件分片上传不继承单次 PUT 的 1 MiB 上限')
})
test('planned multipart sessions enforce each part length before R2 accepts it',async()=>{
  const e=environment();const partSize=5*1024*1024;const size=partSize+1024*1024
  const s=await create(e,'roms/planned.bin',{size,partSize})
  assert.equal(s.partSizeEnforced,true)
  const wrong=await worker.fetch(req(`/roms/planned.bin?uploadId=${s.uploadId}&partNumber=1&marker=${encodeURIComponent(s.marker)}`,
    'PUT',new Uint8Array(1),{'Content-Length':String(partSize-1)},true),e)
  assert.equal(wrong.status,400);assert.equal(count(e.ROMS,'uploadPart'),0)
  const first=await worker.fetch(req(`/roms/planned.bin?uploadId=${s.uploadId}&partNumber=1&marker=${encodeURIComponent(s.marker)}`,
    'PUT',new Uint8Array(partSize),{},true),e)
  assert.equal(first.status,200)
  const second=await worker.fetch(req(`/roms/planned.bin?uploadId=${s.uploadId}&partNumber=2&marker=${encodeURIComponent(s.marker)}`,
    'PUT',new Uint8Array(1024*1024),{},true),e)
  assert.equal(second.status,200)
  const parts=[await first.json(),await second.json()]
  const complete=await worker.fetch(req(`/roms/planned.bin?uploadId=${s.uploadId}`,'POST',
    {parts,marker:s.marker,size},{},true),e)
  assert.equal(complete.status,200);assert.equal((await complete.json()).size,size)
})
test('multipart completion accepts shuffled parts without sorting the full payload',async()=>{
  const e=environment();const s=await create(e,'roms/shuffled.bin',{size:3});const uploaded=[]
  for(let partNumber=1;partNumber<=3;partNumber++){
    const r=await worker.fetch(req(`/roms/shuffled.bin?uploadId=${s.uploadId}&partNumber=${partNumber}`,'PUT',String.fromCharCode(96+partNumber),{},true),e)
    assert.equal(r.status,200);uploaded.push(await r.json())
  }
  const complete=await worker.fetch(req(`/roms/shuffled.bin?uploadId=${s.uploadId}`,'POST',{
    parts:uploaded.reverse(),marker:s.marker,size:3,
  },{},true),e)
  assert.equal(complete.status,200)
  assert.equal(new TextDecoder().decode(e.ROMS.objects.get('roms/shuffled.bin').data),'abc')
})
test('signed part ticket skips the per-part marker HEAD but preserves plan checks and fallback',async()=>{
  const e=environment();const partSize=5*1024*1024;const size=partSize+1
  const s=await create(e,'roms/ticket.bin',{size,partSize})
  assert.equal(s.partTicketInHeader,true);assert.match(s.partTicket,/^8bgpart1\./)
  const wrongUrl=`/roms/ticket.bin?uploadId=${s.uploadId}&partNumber=1&marker=${encodeURIComponent(s.marker)}`
  const wrong=await worker.fetch(req(wrongUrl,'PUT','xx',{
    'Content-Length':'2','X-8BG-Part-Ticket':s.partTicket,
  },true),e)
  assert.equal(wrong.status,400);assert.equal(count(e.ROMS,'head'),0);assert.equal(count(e.ROMS,'uploadPart'),0)
  const url=`/roms/ticket.bin?uploadId=${s.uploadId}&partNumber=2&marker=${encodeURIComponent(s.marker)}`
  const valid=await worker.fetch(req(url,'PUT','x',{
    'Content-Length':'1','X-8BG-Part-Ticket':s.partTicket,
  },true),e)
  assert.equal(valid.status,200);assert.equal(count(e.ROMS,'head'),0,'有效凭据不读取 R2 marker')
  const badTicketParts=s.partTicket.split('.')
  badTicketParts[3]=`${badTicketParts[3][0]==='A'?'B':'A'}${badTicketParts[3].slice(1)}`
  const badTicket=badTicketParts.join('.')
  const fallback=await worker.fetch(req(url,'PUT','x',{
    'Content-Length':'1','X-8BG-Part-Ticket':badTicket,
  },true),e)
  assert.equal(fallback.status,200);assert.equal(count(e.ROMS,'head'),1,'签名无效时回到 marker HEAD 兼容路径')
  const outside=await worker.fetch(req(`/roms/ticket.bin?uploadId=${s.uploadId}&partNumber=3&marker=${encodeURIComponent(s.marker)}`,
    'PUT','x',{'Content-Length':'1','X-8BG-Part-Ticket':s.partTicket},true),e)
  assert.equal(outside.status,400);assert.equal(count(e.ROMS,'head'),2,'越界片号不得使用凭据绕过 marker 校验')
})
test('multipart completion rechecks the current total-size limit before consuming R2 parts',async()=>{
  const e=environment();const s=await create(e,'roms/limit.bin',{size:2*1024*1024})
  e.MAX_MULTIPART_UPLOAD_MB='1'
  const r=await worker.fetch(req(`/roms/limit.bin?uploadId=${s.uploadId}`,'POST',
    {parts:[{partNumber:1,etag:'unused'}],marker:s.marker,size:2*1024*1024},{},true),e)
  assert.equal(r.status,413);assert.equal(count(e.ROMS,'complete'),0)
})
test('transient createMultipartUpload failures return an explicitly retryable storage 503',async()=>{
  const e=environment();e.ROMS.fail.createMultipartUpload=Error('temporary R2 outage')
  const r=await worker.fetch(req('/roms/a?uploads','POST',{size:10}, {},true),e)
  assert.equal(r.status,503);const j=await r.json();assert.equal(j.code,'storage_unavailable');assert.equal(j.retryable,true)
  assert.match(j.error,/开始分片上传/);assert.equal(count(e.ROMS,'createMultipartUpload'),1)
})
test('R2 10025 invalid parts is a distinct non-fatal 409 and keeps the session',async()=>{
  const e=environment();const s=await create(e);const p=await part(e,s)
  e.ROMS.fail.complete=Error('completeMultipartUpload: One or more of the specified parts could not be found. (10025)')
  const send=()=>worker.fetch(req('/'+s.key+'?uploadId='+s.uploadId,'POST',{parts:[p],marker:s.marker,size:3},{},true),e)
  const r=await send();assert.equal(r.status,409);const j=await r.json()
  assert.equal(j.code,'upload_parts_invalid');assert.equal(j.fatal,false);assert.equal(j.retryable,false)
  assert(e.ROMS.objects.has(s.marker),'会话标记必须保留，客户端还要补传');assert.equal(count(e.ROMS,'abort'),0)
  delete e.ROMS.fail.complete;assert.equal((await send()).status,200)
})
test('known-length part is streamed; Request.arrayBuffer is never called',async()=>{
  const e=environment();const s=await create(e);const r=req('/roms/a?uploadId='+s.uploadId+'&partNumber=1','PUT','abc',{'Content-Length':'3'},true)
  r.arrayBuffer=()=>{throw Error('must not buffer known-length part')}
  assert.equal((await worker.fetch(r,e)).status,200);assert.equal(e.ROMS.stats.streamWrites,1)
})
test('known-length planned part stays streaming and FixedLengthStream enforces its byte count',async()=>{
  const previous=globalThis.FixedLengthStream
  globalThis.FixedLengthStream=class extends TransformStream {
    constructor(expected) {
      let seen=0
      super({
        transform(chunk,controller){seen+=chunk.byteLength;if(seen>expected)throw new RangeError('too many bytes');controller.enqueue(chunk)},
        flush(){if(seen!==expected)throw new RangeError('too few bytes')},
      })
    }
  }
  try {
    const e=environment();const size=5*1024*1024;const s=await create(e,'roms/stream-plan.bin',{size,partSize:size})
    const r=await worker.fetch(req(`/roms/stream-plan.bin?uploadId=${s.uploadId}&partNumber=1&marker=${encodeURIComponent(s.marker)}`,
      'PUT',new Uint8Array(size),{'Content-Length':String(size),'X-8BG-Part-Ticket':s.partTicket},true),e)
    assert.equal(r.status,200);assert.equal(e.ROMS.uploads.get(s.uploadId).parts.get(1).data.length,size)
    assert.equal(count(e.ROMS,'head'),0)
  } finally {
    if(previous===undefined)delete globalThis.FixedLengthStream
    else globalThis.FixedLengthStream=previous
  }
})
test('part number header keeps the per-part URL stable and completes the upload',async()=>{
  const e=environment();const s=await create(e)
  const r=req('/roms/a?uploadId='+s.uploadId,'PUT','abc',{'Content-Length':'3','X-8BG-Part-Number':'1'},true)
  const uploaded=await worker.fetch(r,e);assert.equal(uploaded.status,200)
  assert.match(uploaded.headers.get('Server-Timing') || '', /^worker;dur=\d+(?:\.\d+)?$/,
    '上传耗时包含请求体上传与 R2 分片确认')
  assert.match(uploaded.headers.get('Access-Control-Expose-Headers') || '', /Server-Timing/i)
  const partResult=await uploaded.json()
  assert.equal(partResult.partNumberInHeader,true,'成功分片也声明 Worker 当前支持稳定 URL 请求头协议')
  const result=await (await worker.fetch(req('/roms/a?uploadId='+s.uploadId,'POST',{parts:[partResult],marker:s.marker,size:3},{},true),e)).json()
  assert.equal(result.ok,true);assert.equal(result.size,3)
  assert.equal(new URL(r.url).search,'?uploadId='+s.uploadId)
})
test('part number header rejects invalid, conflicting and out-of-scope values',async()=>{
  const e=environment();const s=await create(e)
  for(const value of ['','0','10001','1.5','1,2']){
    const r=await worker.fetch(req('/roms/a?uploadId='+s.uploadId,'PUT','a',{'X-8BG-Part-Number':value},true),e)
    assert.equal(r.status,400,`header value ${JSON.stringify(value)}`)
  }
  const mismatch=await worker.fetch(req('/roms/a?uploadId='+s.uploadId+'&partNumber=1','PUT','a',{'X-8BG-Part-Number':'2'},true),e)
  assert.equal(mismatch.status,400)
  const fallthrough=await worker.fetch(req('/roms/a','PUT','unsafe',{'X-8BG-Part-Number':'1'},true),e)
  assert.equal(fallthrough.status,400);assert.equal(e.ROMS.objects.has('roms/a'),false)
})
test('part number and signed ticket headers are permitted by the CORS preflight response',async()=>{
  const e=environment();const r=await worker.fetch(req('/roms/a?uploadId=up','OPTIONS',undefined,{
    Origin:'https://8bitgo.com','Access-Control-Request-Method':'PUT','Access-Control-Request-Headers':'authorization,content-type,x-8bg-part-number,x-8bg-part-ticket',
  }),e)
  assert.equal(r.status,204);assert.match(r.headers.get('Access-Control-Allow-Headers'),/X-8BG-Part-Number/i);assert.match(r.headers.get('Access-Control-Allow-Headers'),/X-8BG-Part-Ticket/i)
  assert.equal(r.headers.get('Access-Control-Max-Age'),'86400')
})
test('unknown-length part remains compatible via bounded fallback',async()=>{
  const e=environment();const s=await create(e);const r=await worker.fetch(req('/roms/a?uploadId='+s.uploadId+'&partNumber=1','PUT',streamChunks([bytes('abc')]),{},true),e)
  assert.equal(r.status,200);assert.equal(e.ROMS.uploads.get(s.uploadId).parts.get(1).data.length,3)
})
test('unknown oversized part cancels at limit, never consumes arbitrary body to EOF',async()=>{
  const e=environment();const s=await create(e);const stats={};const chunk=new Uint8Array(17*1024*1024)
  const r=await worker.fetch(req('/roms/a?uploadId='+s.uploadId+'&partNumber=1','PUT',streamChunks([chunk,chunk,chunk],stats),{},true),e)
  assert.equal(r.status,413);assert.equal(stats.pulls,2);assert(stats.cancelled);assert.equal(count(e.ROMS,'uploadPart'),0)
})
for (const n of ['0','10001','1.2','nope']) test('partNumber validation '+n,async()=>{
  const e=environment();const s=await create(e);const r=await worker.fetch(req('/roms/a?uploadId='+s.uploadId+'&partNumber='+n,'PUT','a',{},true),e);assert.equal(r.status,400)
})
test('empty part rejected',async()=>{
  const e=environment();const s=await create(e);const r=await worker.fetch(req('/roms/a?uploadId='+s.uploadId+'&partNumber=1','PUT','',{'Content-Length':'0'},true),e);assert.equal(r.status,400)
})
test('transient uploadPart failures are retryable 503, not fatal 409',async()=>{
  const e=environment();const s=await create(e);e.ROMS.fail.uploadPart=Error('temporary R2 outage')
  const r=await worker.fetch(req('/roms/a?uploadId='+s.uploadId+'&partNumber=1','PUT','abc',{},true),e);assert.equal(r.status,503)
  const j=await r.json();assert.equal(j.fatal,false);assert.equal(j.retryable,true);assert(e.ROMS.objects.has(s.marker))
})
test('explicit NoSuchUpload is fatal 409',async()=>{
  const e=environment();const r=await worker.fetch(req('/roms/a?uploadId=missing&partNumber=1','PUT','abc',{},true),e)
  assert.equal(r.status,409);assert.equal((await r.json()).fatal,true)
})
test('transient complete failures preserve multipart session and marker',async()=>{
  const e=environment();const s=await create(e);const p=await part(e,s);e.ROMS.fail.complete=Error('temporary')
  const r=await worker.fetch(req('/roms/a?uploadId='+s.uploadId,'POST',{parts:[p],marker:s.marker,size:3},{},true),e)
  assert.equal(r.status,503);assert.equal((await r.json()).fatal,false);assert(e.ROMS.objects.has(s.marker));assert(e.ROMS.uploads.has(s.uploadId))
})
test('abort failure retains marker and reports failure instead of success',async()=>{
  const e=environment();const s=await create(e);e.ROMS.fail.abort=Error('temporary')
  const r=await worker.fetch(req('/roms/a?uploadId='+s.uploadId+'&marker='+encodeURIComponent(s.marker),'DELETE',undefined,{},true),e)
  assert.equal(r.status,503);const j=await r.json();assert.equal(j.ok,false);assert.equal(j.markerRemoved,false);assert(e.ROMS.objects.has(s.marker))
})
test('explicit nonexistent upload abort still cleans matching marker',async()=>{
  const e=environment();const s=await create(e);e.ROMS.uploads.delete(s.uploadId)
  const r=await worker.fetch(req('/roms/a?uploadId='+s.uploadId+'&marker='+encodeURIComponent(s.marker),'DELETE',undefined,{},true),e)
  assert.equal(r.status,200);assert(!e.ROMS.objects.has(s.marker))
})
test('supplied unrelated marker cannot delete another upload ledger',async()=>{
  const e=environment();const a=await create(e,'a'),b=await create(e,'b');const p=await part(e,a)
  const r=await worker.fetch(req('/a?uploadId='+a.uploadId,'POST',{parts:[p],marker:b.marker,size:3},{},true),e)
  assert.equal(r.status,409);assert(e.ROMS.objects.has(b.marker));assert(e.ROMS.objects.has(a.marker));assert(e.ROMS.uploads.has(a.uploadId))
})
test('legacy random markers are verified, and missing client marker scans beyond first page',async()=>{
  const e=environment(false,2);const s=await create(e);const m=e.ROMS.objects.get(s.marker);e.ROMS.objects.delete(s.marker)
  for(let i=0;i<5;i++)e.ROMS.seed('_uploads/a'+i+'.marker','',{customMetadata:{key:'other',uploadId:'other'}})
  e.ROMS.seed('_uploads/zzzz.marker','',{customMetadata:m.customMetadata});const p=await part(e,s)
  const r=await worker.fetch(req('/roms/a?uploadId='+s.uploadId,'POST',{parts:[p],size:3},{},true),e)
  assert.equal(r.status,200);assert.equal((await r.json()).markerRemoved,true);assert(!e.ROMS.objects.has('_uploads/zzzz.marker'));assert.equal(count(e.ROMS,'list'),3)
})
test('v2 marker cleanup uses point lookup, not bucket scans',async()=>{
  const e=environment();const s=await create(e);const p=await part(e,s)
  const r=await worker.fetch(req('/roms/a?uploadId='+s.uploadId,'POST',{parts:[p],size:3},{},true),e)
  assert.equal((await r.json()).markerRemoved,true);assert.equal(count(e.ROMS,'list'),0);assert.equal(count(e.COVERS,'list'),0)
})
test('legacy scan budget exhaustion returns markerRemoved=false, never false success',async()=>{
  const e=environment(false,1);const s=await create(e);const m=e.ROMS.objects.get(s.marker);e.ROMS.objects.delete(s.marker)
  for(let i=0;i<30;i++)e.ROMS.seed('_uploads/a'+i,'',{customMetadata:{key:'other',uploadId:'other'}})
  e.ROMS.seed('_uploads/zzzz','',{customMetadata:m.customMetadata});const p=await part(e,s)
  const r=await worker.fetch(req('/roms/a?uploadId='+s.uploadId,'POST',{parts:[p],size:3},{},true),e)
  const j=await r.json();assert.equal(j.ok,true);assert.equal(j.markerRemoved,false);assert(e.ROMS.objects.has('_uploads/zzzz'))
})
test('marker write failure aborts newly created session',async()=>{
  const e=environment();e.ROMS.fail.put=Error('temporary');const r=await worker.fetch(req('/a?uploads','POST',{size:3}, {},true),e)
  assert.equal(r.status,503);assert.equal((await r.clone().json()).code,'multipart_marker_write_failed');assert.equal(e.ROMS.uploads.size,0);assert.equal(count(e.ROMS,'abort'),1)
})
test('marker write AND abort failure returns recoverable upload identity',async()=>{
  const e=environment();e.ROMS.fail.put=Error('temporary');e.ROMS.fail.abort=Error('temporary');const r=await worker.fetch(req('/a?uploads','POST',{size:3}, {},true),e)
  const j=await r.json();assert.equal(r.status,503);assert.equal(j.code,'multipart_marker_write_failed');assert(j.cleanupRequired);assert(j.uploadId);assert(j.marker);assert(e.ROMS.uploads.has(j.uploadId))
})
test('multipart listing advances independent cursors in both buckets',async()=>{
  const e=environment(true,2);for(let i=0;i<5;i++)for(const b of [e.ROMS,e.COVERS])b.seed('_uploads/'+i,'',{customMetadata:{key:b.name+'/'+i,uploadId:'u'+i}})
  const seen=new Set();let cursor,pages=0
  do{const j=await(await worker.fetch(req('/multipart'+(cursor?'?cursor='+encodeURIComponent(cursor):''),'GET',undefined,{},true),e)).json()
    for(const o of j.uploads){const k=o.bucket+':'+o.marker;assert(!seen.has(k));seen.add(k)}cursor=j.cursor;assert(++pages<10)
  }while(cursor);assert.equal(seen.size,10);assert.equal(pages,3)
})
test('explicit marker-only delete never claims the multipart upload was aborted',async()=>{
  const e=environment();const s=await create(e);const r=await worker.fetch(req('/multipart?marker='+encodeURIComponent(s.marker),'DELETE',undefined,{},true),e)
  assert.equal(r.status,200);assert((await r.json()).markerOnly);assert(e.ROMS.uploads.has(s.uploadId));assert.equal(count(e.ROMS,'abort'),0)
})
test('invalid parts rejected without completing R2',async()=>{
  const e=environment();const s=await create(e)
  for(const parts of [[],[{partNumber:2,etag:'a'}],[{partNumber:1,etag:{}}],[{partNumber:1,etag:'a'},{partNumber:1,etag:'b'}]]){
    const r=await worker.fetch(req('/roms/a?uploadId='+s.uploadId,'POST',{parts},{},true),e);assert.equal(r.status,400)
  }assert.equal(count(e.ROMS,'complete'),0)
})
test('JSON request size is capped before multipart session creation',async()=>{
  const e=environment();const r=await worker.fetch(req('/a?uploads','POST',{size:1,name:'x'.repeat(20000)},{},true),e)
  assert.equal(r.status,413);assert.equal(count(e.ROMS,'createMultipartUpload'),0)
})

// Protect legitimate Unicode metadata against an unnecessarily narrow local cap.
test('long UTF-8 key and filename remain supported with a long upload identifier',async()=>{
  const e=environment(false)
  const key='a'.repeat(1024), id='u'.repeat(512)
  e.ROMS.createMultipartUpload=async(k,options)=>{
    e.ROMS.uploads.set(id,{key:k,options,parts:new Map()})
    return e.ROMS.resumeMultipartUpload(k,id)
  }
  const r=await worker.fetch(req('/'+key+'?uploads','POST',{size:1,name:'中'.repeat(200)},{},true),e)
  assert.equal(r.status,200)
  const result=await r.json()
  assert.equal(result.uploadId,id)
  assert.equal(e.ROMS.objects.get(result.marker).customMetadata.name,'中'.repeat(200))
})

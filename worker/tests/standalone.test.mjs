import test from 'node:test'
import assert from 'node:assert/strict'
import modular from '../src/index.js'
import standalone from '../standalone/rom-worker.js'
import embed from '../standalone/embed-worker.js'
import { environment,req } from './fixtures.mjs'
test('single-file bundle matches modular ROM responses and bytes',async()=>{
  for(const [path,method,headers] of [['/a','GET',{}],['/a','GET',{Range:'bytes=-2'}],['/a','HEAD',{}],['/%GG','GET',{}],['/a?uploadId=','DELETE',{}]]){
    const e1=environment(),e2=environment();e1.ROMS.seed('a','abcdef');e2.ROMS.seed('a','abcdef')
    const a=await modular.fetch(req(path,method,undefined,headers,true),e1),b=await standalone.fetch(req(path,method,undefined,headers,true),e2)
    const comparableHeaders=response=>[...response.headers].map(([name,value])=>[
      name,name==='server-timing'?value.replace(/worker;dur=\d+(?:\.\d+)?/,'worker;dur=<measured>'):value,
    ])
    assert.equal(a.status,b.status);assert.equal(await a.text(),await b.text());assert.deepEqual(comparableHeaders(a),comparableHeaders(b))
    if(['GET','HEAD'].includes(method)){
      assert.match(a.headers.get('Server-Timing')||'',/worker;dur=\d+(?:\.\d+)?/)
      assert.match(b.headers.get('Server-Timing')||'',/worker;dur=\d+(?:\.\d+)?/)
    }
  }
})
test('standalone bundle completes the multipart round trip',async()=>{
  const e=environment();const s=await(await standalone.fetch(req('/a?uploads','POST',{size:4}, {},true),e)).json()
  const p=await(await standalone.fetch(req('/a?uploadId='+s.uploadId+'&partNumber=1','PUT','data',{'Content-Length':'4'},true),e)).json()
  const r=await standalone.fetch(req('/a?uploadId='+s.uploadId,'POST',{parts:[p],marker:s.marker,size:4},{},true),e)
  assert.equal(r.status,200);assert.equal((await r.json()).markerRemoved,true);assert.equal(await(await standalone.fetch(req('/a'),e)).text(),'data')
})
test('standalone bundle supports the one-upload Sockdrive staging copy',async()=>{
  for(const handler of [modular,standalone]){
    const e=environment();const data=new Uint8Array(32*1024).fill(0x42);const source=e.ROMS.seed('roms/dos/game.zip',data)
    const destination='sockdrive-staging/12345678-1234-1234-1234-123456789abc.zip'
    const r=await handler.fetch(req('/'+destination,'POST',{sourceKey:source.key,sourceSize:source.size,sourceEtag:source.httpEtag},{},true),e)
    assert.equal(r.status,200);assert.deepEqual(e.ROMS.objects.get(destination).data,data)
  }
})
test('standalone embed blocks absolute upstream input',async()=>{
  assert.equal((await embed.fetch(req('/vcsky/https://untrusted.test/a'),{VCSKY_UPSTREAM:'https://trusted.test/vcsky/'})).status,400)
})
test('standalone embed keeps reVCDOS root assets under BASE_PATH',async()=>{
  const env={BASE_PATH:'/embed/vc',VCSKY_UPSTREAM:'https://trusted.test/vcsky/',VCBR_UPSTREAM:'https://br.trusted.test/vcsky/',ASSETS:{fetch:async request=>{
    const path=new URL(request.url).pathname
    if(path==='/')return new Response('<head></head><video src="/intro.mp4"></video><style>.wasted{background-image:url(https://cdn.dos.zone/vcsky/wasted.png)}</style>',{headers:{'Content-Type':'text/html'}})
    if(path==='/game.js')return new Response('const a="/vcsky/";const b="/vcbr/"',{headers:{'Content-Type':'application/javascript'}})
    return new Response('missing',{status:404})
  }}}
  const page=await(await embed.fetch(req('/embed/vc/'),env)).text()
  const script=await(await embed.fetch(req('/embed/vc/game.js'),env)).text()
  assert(page.includes('src="/embed/vc/intro.mp4"'))
  assert(page.includes('url(/embed/vc/vcsky/wasted.png)'))
  assert(script.includes('"/embed/vc/vcsky/"'))
  assert(script.includes('"/embed/vc/vcbr/"'))
})

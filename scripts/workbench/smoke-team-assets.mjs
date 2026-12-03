/** HC-245 A：隔离真实 HTTP/Java/MySQL 正常发布、少量私有边界和保数据回执复核；不启动桌面/Agent。 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CollaborationClient, scanTeamAsset } from '@workbench/collaboration-client'
const [phase,origin,root]=process.argv.slice(2)
assert.ok(['legacy','current'].includes(phase));assert.ok(new URL(origin).hostname==='127.0.0.1');assert.ok(root.startsWith('/private/tmp/hc245-'))
const ok=async p=>{const r=await p;assert.ok(r.ok,JSON.stringify(r));return r.value}
const fail=async(p,code)=>{const r=await p;assert.equal(r.ok,false,JSON.stringify(r));assert.equal(r.error.code,code);return r.error}
function connection(){
  let cookie=''
  const client=new CollaborationClient(origin,async(url,options)=>{cookie=new Headers(options?.headers).get('cookie')??cookie;return fetch(url,options)})
  return {client,raw:async path=>{const r=await fetch(origin+path,{headers:{Origin:origin,'X-Workbench-Protocol-Version':'1',Cookie:cookie}});assert.equal(r.status,200);return (await r.json()).body}}
}
const sockets=Array.from({length:4},connection),[admin,author,reviewer,bystander]=sockets.map(x=>x.client)
try{
  const users=await Promise.all(sockets.map((s,i)=>ok(s.client.signIn(String(80278667+i)))))
  const ws=users[0].workspaces[0].id
  if(phase==='legacy'){
    const f=JSON.parse(await readFile(new URL('../../contracts/fixtures/collaboration.json',import.meta.url),'utf8')).find(x=>x.name==='knowledge-proposal').data
    f.requestId=randomUUID();f.content.candidate.termKey='hc245-receipt';f.content.generationKind='manual'
    const result=await ok(author.createKnowledgeProposal(ws,f))
    await writeFile(join(root,'legacy-request.json'),JSON.stringify({workspaceId:ws,request:f}))
    await writeFile(join(root,'legacy-result.json'),JSON.stringify(result))
    console.log('PASS：旧33表服务已通过真实知识请求建立持久回执。')
  }else{
    const legacy=JSON.parse(await readFile(join(root,'legacy-request.json'),'utf8')),prior=JSON.parse(await readFile(join(root,'legacy-result.json'),'utf8'))
    assert.deepEqual(await ok(author.createKnowledgeProposal(legacy.workspaceId,legacy.request)),prior,'表改名后同一请求重放原响应')
    const before=JSON.parse(await readFile(join(root,'receipt-before.json'),'utf8')),after=JSON.parse(await readFile(join(root,'receipt-after.json'),'utf8'))
    assert.deepEqual(after,before,'action/请求ID/指纹/原响应逐字保留')
    const member=async id=>(await ok(admin.listMembers(ws))).members.find(m=>m.user.id===id)
    const role=async(name,id)=>ok(admin.changeWorkspaceRole(ws,id,{role:name,expectedVersion:(await member(id)).version,requestId:randomUUID()}))
    await role('admin',users[2].user.id)
    const fixtures=JSON.parse(await readFile(new URL('../../contracts/fixtures/team-assets-scan.json',import.meta.url),'utf8'))
    const skill=fixtures.find(x=>x.name==='valid-skill').candidate
    const content=candidate=>({intent:'new',targetAssetId:null,baseVersionId:null,expectedAssetRevision:null,candidate})
    const submitted=await ok(author.createTeamAssetProposal(ws,{content:content(skill),submit:true,requestId:randomUUID()})),id=submitted.proposal.proposalId
    assert.equal(submitted.proposal.status,'submitted')
    assert.equal((await ok(bystander.listTeamAssets(ws))).items.length,0)
    await fail(bystander.readTeamAssetProposal(ws,id),'RESOURCE_NOT_FOUND')
    const workspaceEvents=async socket=>(await socket.raw(`/api/v1/workspaces/${ws}/notifications?afterId=0&limit=100`)).events
    const hidden=events=>events.every(e=>e.objectId!==id)
    assert.ok(hidden((await ok(bystander.listUserNotifications(0,100))).events))
    assert.ok(!hidden((await ok(reviewer.listUserNotifications(0,100))).events))
    assert.ok(!hidden(await workspaceEvents(sockets[2])))
    assert.ok((await ok(reviewer.getInbox())).items.some(x=>x.objectId===id))
    await role('developer',users[2].user.id)
    await fail(reviewer.readTeamAssetProposal(ws,id),'RESOURCE_NOT_FOUND')
    assert.ok(hidden((await ok(reviewer.listUserNotifications(0,100))).events))
    assert.ok(hidden(await workspaceEvents(sockets[2])))
    assert.ok(!(await ok(reviewer.getInbox())).items.some(x=>x.objectId===id))
    async function streamVisible(kind){
      const controller=new AbortController(),events=[];let connected=false
      const timer=setTimeout(()=>controller.abort(),2000)
      const onConnected=()=>{connected=true;setTimeout(()=>controller.abort(),200)}
      await (kind==='workspace'?reviewer.streamProjectNotifications(ws,0,controller.signal,onConnected,async e=>{events.push(e)}):reviewer.streamUserNotifications(0,controller.signal,onConnected,async e=>{events.push(e)}))
      clearTimeout(timer);assert.ok(connected,kind+' SSE 已建立');assert.ok(hidden(events),kind+' 不补发降级后的私有审核事件')
    }
    await streamVisible('workspace');await streamVisible('user')
    const risky=fixtures.find(x=>x.name==='reject-plaintext').candidate
    const error=await fail(author.createTeamAssetProposal(ws,{content:content(risky),submit:true,requestId:randomUUID()}),'ASSET_SCAN_BLOCKED')
    assert.ok(error.scanReport.findings.some(f=>f.ruleId==='CREDENTIAL_ASSIGNMENT'))
    assert.ok(!JSON.stringify(error).includes('synthetic-private-fixture'))
    const approve=async p=>{
      const scan=p.scanReport
      return ok(admin.reviewTeamAssetProposal(ws,p.proposalId,{decision:'approve',expectedRevision:p.revision,baseVersionId:p.content.baseVersionId,expectedAssetRevision:p.content.expectedAssetRevision,ruleSetVersion:scan.ruleSetVersion,contentDigest:scan.contentDigest,confirmedRiskIds:[...new Set(scan.findings.filter(f=>f.severity==='review').map(f=>`${f.ruleId}@${f.location}:${f.line??''}`))],note:'已核对固定材料与风险',requestId:randomUUID()}))
    }
    const published=await approve(submitted.proposal),assetId=published.proposal.publishedAssetId,versionId=published.proposal.publishedVersionId
    assert.equal(published.proposal.status,'published')
    assert.ok((await ok(bystander.listTeamAssets(ws))).items.some(x=>x.assetId===assetId))
    const fixed=await ok(bystander.readTeamAssetVersion(ws,assetId,versionId));assert.deepEqual(fixed.candidate,skill)
    assert.equal(fixed.contentDigest,scanTeamAsset(skill).contentDigest,'TS/Java 实际发布摘要一致')
    const resolved=await ok(bystander.resolveTeamAssets(ws,{selections:[{assetId,versionId}],repositoryIds:[],ruleSetVersion:'1'}));assert.equal(resolved.items[0].status,'ready')
    const mcp=fixtures.find(x=>x.name==='valid-http-slots').candidate
    const proposal2=await ok(author.createTeamAssetProposal(ws,{content:content(mcp),submit:true,requestId:randomUUID()}))
    const noRiskAck={decision:'approve',expectedRevision:proposal2.proposal.revision,baseVersionId:null,expectedAssetRevision:null,ruleSetVersion:'1',contentDigest:proposal2.proposal.scanReport.contentDigest,confirmedRiskIds:[],note:'尚未确认风险',requestId:randomUUID()}
    await fail(admin.reviewTeamAssetProposal(ws,proposal2.proposal.proposalId,noRiskAck),'INVALID_REQUEST')
    await approve(proposal2.proposal)
    const current=await ok(bystander.readTeamAsset(ws,assetId))
    await ok(admin.withdrawTeamAsset(ws,assetId,{expectedRevision:current.item.revision,note:'隔离冒烟下架',requestId:randomUUID()}))
    assert.equal((await ok(bystander.resolveTeamAssets(ws,{selections:[{assetId,versionId}],repositoryIds:[],ruleSetVersion:'1'}))).items[0].status,'withdrawn')
    assert.deepEqual((await ok(bystander.readTeamAssetVersion(ws,assetId,versionId))).candidate,skill,'下架不篡改已发布固定版本')
    const proof={result:'PASS',realJavaMySql:true,legacyReceiptExact:true,proposalPublishResolve:true,staticScanReportSafe:true,reviewRiskAcknowledgement:true,privateProposal404:true,privateWorkspaceAndUserPagesAndSse:true,inboxRevocation:true,downstreamResolveWithdrawn:true,immutablePublishedVersion:true,desktop:false,agent:false,workspaceId:ws,assetId,versionId}
    await writeFile(join(root,'team-assets-evidence.json'),JSON.stringify(proof,null,2)+'\n')
    console.log(JSON.stringify(proof))
  }
}finally{for(const s of sockets)s.client.dispose()}

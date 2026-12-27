// Exact pinned 1.19.4 state, readiness and bootstrap source windows (bin/opencode.exe sha256
// darwin-arm64: 417af53923f3d529759ab85ce3e8dd09116f742efcd332de591d2da6ebae696b,
// linux-x64: 538fcb1b6408c8d4608822acee19f7ff5b3a3eb3383c0633c4f06170857312a7).
// Only the pure TUI facade and readiness getter are evaluated; no runtime process is started.
const TARGETS = {
  "darwin-arm64": {
    facadeName: "Cl",
    windows: [
      {
        "name": "loadedSessionLookup",
        "offset": 106660883,
        "source": "session:{get(c){let L=ne(s.session,c,(A)=>A.id);if(L.found)return s.session[L.index];return}"
      },
      {
        "name": "sessionStatusService",
        "offset": 104735422,
        "source": "class Y_ extends L()(\"@opencode/SessionStatus\"){}var ai=W(Y_,g(function*(){let e=yield*Rr,t=yield*Ci(l(\"SessionStatus.state\")(()=>_(new Map))),o=l(\"SessionStatus.get\")(function*(i){return(yield*_t(t)).get(i)??{type:\"idle\"}}),s=l(\"SessionStatus.list\")(function*(){return new Map(yield*_t(t))}),r=l(\"SessionStatus.set\")(function*(i,u){let y=yield*_t(t);if(yield*e.publish(Cs.Status,{sessionID:i,status:u}),u.type===\"idle\"){yield*e.publish(Cs.Idle,{sessionID:i}),y.delete(i);return}y.set(i,u)});return Y_.of({get:o,list:s,set:r})})),qk=bt({service:Y_,layer:ai,deps:[Zi]});"
      },
      {
        "name": "tuiStateFactory",
        "offset": 109460099,
        "source": "function Cl(e){return{get ready(){return e.ready},get config(){return e.data.config},get provider(){return e.data.provider},get path(){return e.path},get vcs(){if(!e.data.vcs)return;return{branch:e.data.vcs.branch,default_branch:e.data.vcs.default_branch}},session:{count(){return e.data.session.length},get(t){return e.session.get(t)},diff(t){return(e.data.session_diff[t]??[]).flatMap((r)=>r.file===void 0?[]:[{...r,file:r.file}])},todo(t){return e.data.todo[t]??[]},messages(t){return e.data.message[t]??[]},status(t){return e.data.session_status[t]},permission(t){return e.data.permission[t]??[]},question(t){return e.data.question[t]??[]}},part(t){return e.data.part[t]??[]},lsp(){return e.data.lsp.map((t)=>({id:t.id,root:t.root,status:t.status}))},mcp(){return Object.entries(e.data.mcp).sort(([t],[r])=>t.localeCompare(r)).map(([t,r])=>({name:t,status:r.status,error:r.status===\"failed\"?r.error:void 0}))}}}"
      },
      {
        "name": "syncReady",
        "offset": 106660772,
        "source": "get ready(){if(e.skipInitialLoading)return!0;return s.status!==\"loading\"}"
      },
      {
        "name": "bootstrapStatusPhase",
        "offset": 106659668,
        "source": "if(s.status!==\"complete\")t(\"status\",\"partial\");Promise.all([...H.continue?[]:[g.then((P)=>t(\"session\",Lr(P)))],_.then((P)=>t(\"console_state\",Lr(P))),l.client.command.list({workspace:A}).then((P)=>t(\"command\",Lr(P.data??[]))),l.client.lsp.status({workspace:A}).then((P)=>t(\"lsp\",Lr(P.data??[]))),l.client.mcp.status({workspace:A}).then((P)=>t(\"mcp\",Lr(P.data??{}))),l.client.experimental.resource.list({workspace:A}).then((P)=>t(\"mcp_resource\",Lr(P.data??{}))),l.client.formatter.status({workspace:A}).then((P)=>t(\"formatter\",Lr(P.data??[]))),l.client.session.status({workspace:A}).then((P)=>{t(\"session_status\",Lr(P.data??{}))}),l.client.provider.auth({workspace:A}).then((P)=>t(\"provider_auth\",Lr(P.data??{}))),l.client.vcs.get({workspace:A}).then((P)=>t(\"vcs\",Lr(P.data))),i.workspace.sync()]).then(()=>{t(\"status\",\"complete\")})"
      }
    ],
  },
  "linux-x64": {
    facadeName: "Il",
    windows: [
      {
        "name": "loadedSessionLookup",
        "offset": 127500868,
        "source": "session:{get(c){let L=ne(s.session,c,(I)=>I.id);if(L.found)return s.session[L.index];return}"
      },
      {
        "name": "sessionStatusService",
        "offset": 125575435,
        "source": "class Yh extends R()(\"@opencode/SessionStatus\"){}var ri=X(Yh,m(function*(){let e=yield*Cr,t=yield*Io(l(\"SessionStatus.state\")(()=>h(new Map))),s=l(\"SessionStatus.get\")(function*(a){return(yield*ht(t)).get(a)??{type:\"idle\"}}),n=l(\"SessionStatus.list\")(function*(){return new Map(yield*ht(t))}),i=l(\"SessionStatus.set\")(function*(a,u){let v=yield*ht(t);if(yield*e.publish(Es.Status,{sessionID:a,status:u}),u.type===\"idle\"){yield*e.publish(Es.Idle,{sessionID:a}),v.delete(a);return}v.set(a,u)});return Yh.of({get:s,list:n,set:i})})),j1=$t({service:Yh,layer:ri,deps:[Yo]});"
      },
      {
        "name": "tuiStateFactory",
        "offset": 130300105,
        "source": "function Il(e){return{get ready(){return e.ready},get config(){return e.data.config},get provider(){return e.data.provider},get path(){return e.path},get vcs(){if(!e.data.vcs)return;return{branch:e.data.vcs.branch,default_branch:e.data.vcs.default_branch}},session:{count(){return e.data.session.length},get(t){return e.session.get(t)},diff(t){return(e.data.session_diff[t]??[]).flatMap((r)=>r.file===void 0?[]:[{...r,file:r.file}])},todo(t){return e.data.todo[t]??[]},messages(t){return e.data.message[t]??[]},status(t){return e.data.session_status[t]},permission(t){return e.data.permission[t]??[]},question(t){return e.data.question[t]??[]}},part(t){return e.data.part[t]??[]},lsp(){return e.data.lsp.map((t)=>({id:t.id,root:t.root,status:t.status}))},mcp(){return Object.entries(e.data.mcp).sort(([t],[r])=>t.localeCompare(r)).map(([t,r])=>({name:t,status:r.status,error:r.status===\"failed\"?r.error:void 0}))}}}"
      },
      {
        "name": "syncReady",
        "offset": 127500757,
        "source": "get ready(){if(e.skipInitialLoading)return!0;return s.status!==\"loading\"}"
      },
      {
        "name": "bootstrapStatusPhase",
        "offset": 127499653,
        "source": "if(s.status!==\"complete\")t(\"status\",\"partial\");Promise.all([...H.continue?[]:[p.then((P)=>t(\"session\",Qr(P)))],j.then((P)=>t(\"console_state\",Qr(P))),l.client.command.list({workspace:I}).then((P)=>t(\"command\",Qr(P.data??[]))),l.client.lsp.status({workspace:I}).then((P)=>t(\"lsp\",Qr(P.data??[]))),l.client.mcp.status({workspace:I}).then((P)=>t(\"mcp\",Qr(P.data??{}))),l.client.experimental.resource.list({workspace:I}).then((P)=>t(\"mcp_resource\",Qr(P.data??{}))),l.client.formatter.status({workspace:I}).then((P)=>t(\"formatter\",Qr(P.data??[]))),l.client.session.status({workspace:I}).then((P)=>{t(\"session_status\",Qr(P.data??{}))}),l.client.provider.auth({workspace:I}).then((P)=>t(\"provider_auth\",Qr(P.data??{}))),l.client.vcs.get({workspace:I}).then((P)=>t(\"vcs\",Qr(P.data))),i.workspace.sync()]).then(()=>{t(\"status\",\"complete\")})"
      }
    ],
  },
}

const TARGET = `${process.platform}-${process.arch}`
export const RUNTIME_SESSION_STATE = TARGETS[TARGET]?.windows

const compiled = TARGETS[TARGET] ?? TARGETS["darwin-arm64"]
const facade = new Function(`${compiled.windows.find((window) => window.name === "tuiStateFactory").source}\nreturn ${compiled.facadeName}`)()
const readiness = new Function("e", "s", `return { ${compiled.windows.find((window) => window.name === "syncReady").source} }`)

export const nativeTuiState = (sync) => facade(sync)
export const nativeReadiness = (options, state) => readiness(options, state)

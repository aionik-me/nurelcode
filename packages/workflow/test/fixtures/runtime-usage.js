const TARGETS = {
  "darwin-arm64": {
    decimal: "Fe",
    reserve: "w4",
    exports: "return { compatible: ie, sdk: Gt, runtime: $s, get: _S, overflow: Po }",
    windows: [
      { name: "compatibleUsage", offset: 113706576,
        source: "function ie(n){var i,r,d,m,f,c;if(n==null)return{inputTokens:{total:void 0,noCache:void 0,cacheRead:void 0,cacheWrite:void 0},outputTokens:{total:void 0,text:void 0,reasoning:void 0},raw:void 0};let g=(i=n.prompt_tokens)!=null?i:0,y=(r=n.completion_tokens)!=null?r:0,a=(m=(d=n.prompt_tokens_details)==null?void 0:d.cached_tokens)!=null?m:0,h=(c=(f=n.completion_tokens_details)==null?void 0:f.reasoning_tokens)!=null?c:0;return{inputTokens:{total:g,noCache:g-a,cacheRead:a,cacheWrite:void 0},outputTokens:{total:y,text:y-h,reasoning:h},raw:n}}" },
      { name: "sdkUsage", offset: 101286220,
        source: "function Gt(r){return{inputTokens:r.inputTokens.total,inputTokenDetails:{noCacheTokens:r.inputTokens.noCache,cacheReadTokens:r.inputTokens.cacheRead,cacheWriteTokens:r.inputTokens.cacheWrite},outputTokens:r.outputTokens.total,outputTokenDetails:{textTokens:r.outputTokens.text,reasoningTokens:r.outputTokens.reasoning},totalTokens:Ge(r.inputTokens.total,r.outputTokens.total),raw:r.raw,reasoningTokens:r.outputTokens.reasoning,cachedInputTokens:r.inputTokens.cacheRead}}" },
      { name: "sdkAdd", offset: 101287910,
        source: "function Ge(r,n){return r==null&&n==null?void 0:(r!=null?r:0)+(n!=null?n:0)}" },
      { name: "runtimeUsage", offset: 104745833,
        source: "function $s(e){if(!e||typeof e!==\"object\")return;let t=e,o=Object.entries({inputTokens:t.inputTokens,outputTokens:t.outputTokens,totalTokens:t.totalTokens,reasoningTokens:t.outputTokenDetails?.reasoningTokens??t.reasoningTokens,cacheReadInputTokens:t.inputTokenDetails?.cacheReadTokens??t.cachedInputTokens,cacheWriteInputTokens:t.inputTokenDetails?.cacheWriteTokens}).filter((s)=>s[1]!==void 0);return o.length===0?void 0:Object.fromEntries(o)}" },
      { name: "getUsage", offset: 101551335,
        source: "var _S=(e)=>{let t=(y)=>Number.isFinite(y)?y:0,r=(y)=>Math.max(0,t(y)),n=r(e.usage.inputTokens??0),i=r(e.usage.outputTokens??0),o=r(e.usage.reasoningTokens??0),s=r(e.usage.cacheReadInputTokens??0),f=r(Number(e.usage.cacheWriteInputTokens??e.metadata?.anthropic?.cacheCreationInputTokens??e.metadata?.vertex?.cacheCreationInputTokens??e.metadata?.bedrock?.usage?.cacheWriteInputTokens??e.metadata?.venice?.usage?.cacheCreationInputTokens??0)),p=r(n-s-f),m={total:e.usage.totalTokens,input:p,output:r(i-o),reasoning:o,cache:{write:f,read:s}},u=n,h=e.model.cost?.tiers?.filter((y)=>y.tier.type===\"context\"&&u>y.tier.size).sort((y,E)=>E.tier.size-y.tier.size)[0]??(e.model.cost?.experimentalOver200K&&u>200000?e.model.cost.experimentalOver200K:e.model.cost),S=e.metadata?.copilot?.totalNanoAiu;return{cost:typeof S===\"number\"&&Number.isFinite(S)&&S>=0?new Fe(S).div(100000000000).toNumber():r(new Fe(0).add(new Fe(m.input).mul(t(h?.input??0)).div(1e6)).add(new Fe(m.output).mul(t(h?.output??0)).div(1e6)).add(new Fe(m.cache.read).mul(t(h?.cache?.read??0)).div(1e6)).add(new Fe(m.cache.write).mul(t(h?.cache?.write??0)).div(1e6)).add(new Fe(m.reasoning).mul(t(h?.output??0)).div(1e6)).toNumber()),tokens:m}};" },
      { name: "overflow", offset: 104791285,
        source: "var Yc=20000;function gs(e){let t=e.model.limit.context;if(t===0)return 0;let o=e.cfg.compaction?.reserved??Math.min(Yc,w4(e.model,e.outputTokenMax));return e.model.limit.input?Math.max(0,e.model.limit.input-o):Math.max(0,t-w4(e.model,e.outputTokenMax))}function Po(e){if(e.cfg.compaction?.auto===!1)return!1;if(e.model.limit.context===0)return!1;return(e.tokens.total||e.tokens.input+e.tokens.output+e.tokens.cache.read+e.tokens.cache.write)>=gs(e)}" },
    ],
  },
  "linux-x64": {
    decimal: "je",
    reserve: "IS",
    exports: "return { compatible: ie, sdk: Gt, runtime: Bs, get: h4, overflow: To }",
    windows: [
      { name: "compatibleUsage", offset: 134546617,
        source: "function ie(n){var i,r,d,h,g,c;if(n==null)return{inputTokens:{total:void 0,noCache:void 0,cacheRead:void 0,cacheWrite:void 0},outputTokens:{total:void 0,text:void 0,reasoning:void 0},raw:void 0};let m=(i=n.prompt_tokens)!=null?i:0,_=(r=n.completion_tokens)!=null?r:0,o=(h=(d=n.prompt_tokens_details)==null?void 0:d.cached_tokens)!=null?h:0,p=(c=(g=n.completion_tokens_details)==null?void 0:g.reasoning_tokens)!=null?c:0;return{inputTokens:{total:m,noCache:m-o,cacheRead:o,cacheWrite:void 0},outputTokens:{total:_,text:_-p,reasoning:p},raw:n}}" },
      { name: "sdkUsage", offset: 122126264,
        source: "function Gt(r){return{inputTokens:r.inputTokens.total,inputTokenDetails:{noCacheTokens:r.inputTokens.noCache,cacheReadTokens:r.inputTokens.cacheRead,cacheWriteTokens:r.inputTokens.cacheWrite},outputTokens:r.outputTokens.total,outputTokenDetails:{textTokens:r.outputTokens.text,reasoningTokens:r.outputTokens.reasoning},totalTokens:Ge(r.inputTokens.total,r.outputTokens.total),raw:r.raw,reasoningTokens:r.outputTokens.reasoning,cachedInputTokens:r.inputTokens.cacheRead}}" },
      { name: "sdkAdd", offset: 122127954,
        source: "function Ge(r,n){return r==null&&n==null?void 0:(r!=null?r:0)+(n!=null?n:0)}" },
      { name: "runtimeUsage", offset: 125585846,
        source: "function Bs(e){if(!e||typeof e!==\"object\")return;let t=e,s=Object.entries({inputTokens:t.inputTokens,outputTokens:t.outputTokens,totalTokens:t.totalTokens,reasoningTokens:t.outputTokenDetails?.reasoningTokens??t.reasoningTokens,cacheReadInputTokens:t.inputTokenDetails?.cacheReadTokens??t.cachedInputTokens,cacheWriteInputTokens:t.inputTokenDetails?.cacheWriteTokens}).filter((n)=>n[1]!==void 0);return s.length===0?void 0:Object.fromEntries(s)}" },
      { name: "getUsage", offset: 122391379,
        source: "var h4=(e)=>{let t=(w)=>Number.isFinite(w)?w:0,r=(w)=>Math.max(0,t(w)),n=r(e.usage.inputTokens??0),i=r(e.usage.outputTokens??0),s=r(e.usage.reasoningTokens??0),a=r(e.usage.cacheReadInputTokens??0),f=r(Number(e.usage.cacheWriteInputTokens??e.metadata?.anthropic?.cacheCreationInputTokens??e.metadata?.vertex?.cacheCreationInputTokens??e.metadata?.bedrock?.usage?.cacheWriteInputTokens??e.metadata?.venice?.usage?.cacheCreationInputTokens??0)),g=r(n-a-f),y={total:e.usage.totalTokens,input:g,output:r(i-s),reasoning:s,cache:{write:f,read:a}},u=n,v=e.model.cost?.tiers?.filter((w)=>w.tier.type===\"context\"&&u>w.tier.size).sort((w,b)=>b.tier.size-w.tier.size)[0]??(e.model.cost?.experimentalOver200K&&u>200000?e.model.cost.experimentalOver200K:e.model.cost),E=e.metadata?.copilot?.totalNanoAiu;return{cost:typeof E===\"number\"&&Number.isFinite(E)&&E>=0?new je(E).div(100000000000).toNumber():r(new je(0).add(new je(y.input).mul(t(v?.input??0)).div(1e6)).add(new je(y.output).mul(t(v?.output??0)).div(1e6)).add(new je(y.cache.read).mul(t(v?.cache?.read??0)).div(1e6)).add(new je(y.cache.write).mul(t(v?.cache?.write??0)).div(1e6)).add(new je(y.reasoning).mul(t(v?.output??0)).div(1e6)).toNumber()),tokens:y}};" },
      { name: "overflow", offset: 125631297,
        source: "var $c=20000;function ms(e){let t=e.model.limit.context;if(t===0)return 0;let s=e.cfg.compaction?.reserved??Math.min($c,IS(e.model,e.outputTokenMax));return e.model.limit.input?Math.max(0,e.model.limit.input-s):Math.max(0,t-IS(e.model,e.outputTokenMax))}function To(e){if(e.cfg.compaction?.auto===!1)return!1;if(e.model.limit.context===0)return!1;return(e.tokens.total||e.tokens.input+e.tokens.output+e.tokens.cache.read+e.tokens.cache.write)>=ms(e)}" },
    ],
  },
}

const TARGET = `${process.platform}-${process.arch}`
export const RUNTIME_USAGE = TARGETS[TARGET]?.windows

// What those functions reach beyond themselves. Decimal stands in for the runtime's decimal.js, which
// getUsage prices with; for these counts and prices doubles give the same sums. outputReserve stands
// in for the runtime's output reserve, which the overflow check never reaches with NurelCode's
// configuration (compaction.reserved 0, and a per-model limit.input).
class Decimal {
  constructor(value) { this.value = Number(value?.value ?? value) }
  add(other) { return new Decimal(this.value + new Decimal(other).value) }
  mul(other) { return new Decimal(this.value * new Decimal(other).value) }
  div(other) { return new Decimal(this.value / new Decimal(other).value) }
  toNumber() { return this.value }
}
const outputReserve = () => { throw new Error("the overflow check reached the runtime's output reserve, which NurelCode's configuration never does") }
const compiled = TARGETS[TARGET] ?? TARGETS["darwin-arm64"]
const runtime = new Function(compiled.decimal, compiled.reserve, `${compiled.windows.map((window) => window.source).join("\n")}\n${compiled.exports}`)(Decimal, outputReserve)

/**
 * A reply's final usage (as it reaches the runtime's SDK) as the runtime keeps it: the SDK's usage
 * (normalized), the message's tokens and its cost, model being the model as the runtime has it (its
 * cost, if any).
 */
export function runtimeUsage(usage, model = {}) {
  const normalized = runtime.sdk(runtime.compatible(usage))
  const stored = runtime.get({ model, usage: runtime.runtime(normalized) ?? {}, metadata: undefined })
  return { normalized, tokens: stored.tokens, cost: stored.cost }
}

/** Whether the runtime compacts once a reply with these tokens ends, on a model with this limit, compaction configured as NurelCode does (auto, reserved 0). */
export const runtimeCompacts = (tokens, limit) => runtime.overflow({ cfg: { compaction: { auto: true, reserved: 0 } }, model: { limit }, tokens })

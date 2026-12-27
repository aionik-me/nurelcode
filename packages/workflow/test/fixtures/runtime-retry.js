import { RUNTIME_PROVIDER_FETCH_TARGETS } from "./runtime-provider-fetch.js"

// The pinned runtime's own decision to send a request again once its stream failed (opencode-ai 1.19.4,
// bin/opencode.exe sha256 darwin-arm64: 417af53923f3d529759ab85ce3e8dd09116f742efcd332de591d2da6ebae696b,
// linux-x64: 538fcb1b6408c8d4608822acee19f7ff5b3a3eb3383c0633c4f06170857312a7), each window the exact
// bytes at its offset in that target's binary: its error conversion (k5/_5, MessageV2.fromError) makes
// a named error of what the stream failed with, and its session retry (sd, SessionRetry.retryable,
// which the session processor's retry schedule asks) decides from that whether to send the whole
// request again. It retries an API error marked retryable, of a 5xx status, or whose message or body
// reads as a passing failure, and any other error whose message does (retryWords). Outside the windows
// are stand-ins for what they reach that the errors tested here never do: the schema helpers the named
// errors are declared with (only their names matter to isInstance), the runtime's other error classes
// (a plain Error is none of them), and its provider error parser (an HTTP answer is given as the
// APIError that parser makes of it). The provider errors are the windows
// test/fixtures/runtime-provider-fetch.js holds. test/final-words.test.js checks these bytes against
// the installed pinned runtime.
const TARGETS = {
  "darwin-arm64": {
    preamble: `const a = {}, z = {}, Ce = {}, c = (value) => value, H = (value) => value, re = () => ({}), Ld = () => true, A = (fields) => ({ annotate: () => fields })
const never = { isInstance: () => false }, X5 = never, Ap = never, Fn = never
const Qr = () => { throw new Error("no provider error reaches the parser here") }, Xr = Qr, rf = () => undefined
let cf, Qy`,
    postamble: `const BR = hn.create("MessageAbortedError", {}), ej = hn.create("ProviderAuthError", {})
return { fromError: k5, retryable: sd, APIError: cf }`,
    windows: [
      { name: "isRecord", offset: 89244893,
        source: "function qe(n){return!!n&&typeof n===\"object\"&&!Array.isArray(n)}" },
      { name: "iife", offset: 101478038,
        source: "function Ko(e){return e()}" },
      { name: "errorText", offset: 89247867,
        source: "function Ye(e){if(e instanceof Error){if(e.message)return e.message;if(e.name)return e.name}if(qe(e)&&typeof e.message===\"string\"&&e.message)return e.message;if(qe(e)&&qe(e.data)&&typeof e.data.message===\"string\"&&e.data.message)return e.data.message;let n=String(e);if(n&&n!==\"[object Object]\")return n;let r=rf(e);if(r)return r;return\"unknown error\"}" },
      { name: "namedError", offset: 89243887,
        source: "class hn extends Error{static hasName(e,t){return typeof e===\"object\"&&e!==null&&\"name\"in e&&e.name===t}static create(e,t){return hn.createSchemaClass(e,Ld(t)?t:A(t))}static createSchemaClass(e,t){let n=A({name:H(e),data:t}).annotate({identifier:e}),s=class extends hn{data;static Schema=n;static EffectSchema=n;static tag=e;name=e;constructor(r,i){super(e,i);this.data=r;this.name=e}static isInstance(r){return hn.hasName(r,e)}schema(){return n}toObject(){return{name:e,data:this.data}}};return Object.defineProperty(s,\"name\",{value:e}),s}static Unknown=hn.create(\"UnknownError\",{message:a,ref:c(a)})}" },
      { name: "sessionErrors", offset: 101404242,
        source: "cf=hn.create(\"APIError\",{message:a,statusCode:c(Ce),isRetryable:z,responseHeaders:c(re(a,a)),responseBody:c(a),metadata:c(re(a,a))}),Qy=hn.create(\"ContextOverflowError\",{message:a,responseBody:c(a)})" },
      { name: "fromError", offset: 101533000,
        source: "function k5(e,t){switch(!0){case(e instanceof DOMException&&e.name===\"AbortError\"):return new BR({message:e.message},{cause:e}).toObject();case X5.isInstance(e):return e;case Ap.isInstance(e):return new ej({providerID:t.providerID,message:e.message},{cause:e}).toObject();case e?.code===\"ECONNRESET\":return new cf({message:\"Connection reset by server\",isRetryable:!0,metadata:{code:e.code??\"\",syscall:e.syscall??\"\",message:e.message??\"\"}},{cause:e}).toObject();case(e instanceof Error&&e.code===\"ZlibError\"):if(t.aborted)return new BR({message:e.message},{cause:e}).toObject();return new cf({message:\"Response decompression failed\",isRetryable:!0,metadata:{code:e.code,message:e.message}},{cause:e}).toObject();case e instanceof uS:return new cf({message:e.message,isRetryable:!0,metadata:{code:e.name,timeoutMs:String(e.ms)}},{cause:e}).toObject();case e instanceof Mp:return new cf({message:e.message,isRetryable:!0,metadata:{code:e.name}},{cause:e}).toObject();case Fn.isInstance(e):let r=Qr({providerID:t.providerID,error:e});if(r.type===\"context_overflow\")return new Qy({message:r.message,responseBody:r.responseBody},{cause:e}).toObject();return new cf({message:r.message,statusCode:r.statusCode,isRetryable:r.isRetryable,responseHeaders:r.responseHeaders,responseBody:r.responseBody,metadata:r.metadata},{cause:e}).toObject();case e instanceof Error:return new hn.Unknown({message:Ye(e)},{cause:e}).toObject();default:try{let n=Xr(e);if(n){if(n.type===\"context_overflow\")return new Qy({message:n.message,responseBody:n.responseBody},{cause:e}).toObject();return new cf({message:n.message,isRetryable:n.isRetryable,responseBody:n.responseBody},{cause:e}).toObject()}}catch{}return new hn.Unknown({message:JSON.stringify(e)},{cause:e}).toObject()}}" },
      { name: "retryWords", offset: 104791735,
        source: "var Gc=\"Free usage exceeded, subscribe to Go\",Kc=\"https://opencode.ai/go\",zc=2000,Hc=2,Jc=0.25,Xc=30000,Zc=2147483647,Qc=5,ed=[/429|500|502|503|504|524/i,/rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests/i,/overloaded|service unavailable|service_unavailable|service-unavailable|internal error|internal_error|internal server error|server error|server_error|server-error|provider returned error|provider_returned_error|provider-returned-error/i,/terminated|fetch failed|failed to fetch|network[-_\\s]error|upstream connect|connection error|connection refused|connection lost|socket connection was closed|socket hang up|reset before headers|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout/i,/^timeout$|\\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\\b/i,/try your request again|retry your request|resource exhausted|resource_exhausted/i,/\\btry again (?:later|in\\b)|\\b(?:currently|temporarily) at capacity\\b/i];" },
      { name: "retryable", offset: 104793235,
        source: "function sd(e,t){if(Qy.isInstance(e))return;if(cf.isInstance(e)){let r=e.data.statusCode;if(!e.data.isRetryable&&!(r!==void 0&&r>=500)&&!ys(e.data.message)&&!ys(e.data.responseBody))return;if(e.data.responseBody?.includes(\"FreeUsageLimitError\"))return{message:Gc,action:{reason:\"free_tier_limit\",provider:t,title:\"Free limit reached\",message:\"Subscribe to OpenCode Go for reliable access to the best open-source models for $10/month.\",label:\"subscribe\",link:Kc}};if(e.data.responseBody?.includes(\"GoUsageLimitError\")){let i=rd(e.data.responseBody),u=vs(i?.metadata?.workspace),y=vs(i?.metadata?.limitName),S=nd(e.data.responseHeaders?.[\"retry-after\"]),b=Ko(()=>{if(S===void 0)return\"\";let E=Math.max(0,Math.ceil(S)),v=Math.floor(E/86400),f=Math.floor(E%86400/3600),Q=Math.ceil(E%3600/60),n=(ee,te)=>`${ee} ${te}${ee===1?\"\":\"s\"}`;if(v>0)return f>0?`${n(v,\"day\")} ${n(f,\"hour\")}`:n(v,\"day\");if(f>0)return Q>0?`${n(f,\"hour\")} ${n(Q,\"minute\")}`:n(f,\"hour\");return Q>0?n(Q,\"minute\"):\"less than a minute\"}),p=`${y?`${y} usage limit`:\"Usage limit\"} reached. It will reset in ${b}. To continue using this model now, enable usage from your available balance`,w=`https://opencode.ai/workspace/${u}/go`;return{message:`${p} - ${w}`,action:{reason:\"account_rate_limit\",provider:t,title:\"Go limit reached\",message:p,label:\"open settings\",link:w}}}return{message:e.data.message.includes(\"Overloaded\")?\"Provider is overloaded\":e.data.message}}let o=qe(e.data)?e.data.message:void 0;if(typeof o!==\"string\")return;let s=o.toLowerCase();if(s.includes(\"too_many_requests\"))return{message:\"Too Many Requests\"};if(s.includes(\"exhausted\")||s.includes(\"unavailable\"))return{message:\"Provider is overloaded\"};if(ys(o))return{message:o};return}function ys(e){return typeof e===\"string\"&&ed.some((t)=>t.test(e))}function vs(e){if(e===void 0||e===null)return\"\";return String(e)}function nd(e){let t=Number.parseFloat(vs(e));if(Number.isNaN(t))return;return t}function rd(e){return Ko(()=>{try{if(typeof e!==\"string\")return;return JSON.parse(e)}catch{return}})}" },
    ],
  },
  "linux-x64": {
    preamble: `const o = {}, z = {}, Le = {}, c = (value) => value, U = (value) => value, re = () => ({}), Qd = () => true, p = (fields) => ({ annotate: () => fields })
const never = { isInstance: () => false }, Z5 = never, pA = never, Pn = never
const Qr = () => { throw new Error("no provider error reaches the parser here") }, Xr = Qr, og = () => undefined
let cg, N0`,
    postamble: `const DC = Hn.create("MessageAbortedError", {}), eM = Hn.create("ProviderAuthError", {})
return { fromError: _5, retryable: sd, APIError: cg }`,
    windows: [
      { name: "isRecord", offset: 110085335,
        source: "function je(n){return!!n&&typeof n===\"object\"&&!Array.isArray(n)}" },
      { name: "iife", offset: 122318082,
        source: "function Ki(e){return e()}" },
      { name: "errorText", offset: 110088309,
        source: "function Ye(e){if(e instanceof Error){if(e.message)return e.message;if(e.name)return e.name}if(je(e)&&typeof e.message===\"string\"&&e.message)return e.message;if(je(e)&&je(e.data)&&typeof e.data.message===\"string\"&&e.data.message)return e.data.message;let n=String(e);if(n&&n!==\"[object Object]\")return n;let r=og(e);if(r)return r;return\"unknown error\"}" },
      { name: "namedError", offset: 110084330,
        source: "class Hn extends Error{static hasName(e,t){return typeof e===\"object\"&&e!==null&&\"name\"in e&&e.name===t}static create(e,t){return Hn.createSchemaClass(e,Qd(t)?t:p(t))}static createSchemaClass(e,t){let a=p({name:U(e),data:t}).annotate({identifier:e}),n=class extends Hn{data;static Schema=a;static EffectSchema=a;static tag=e;name=e;constructor(s,r){super(e,r);this.data=s;this.name=e}static isInstance(s){return Hn.hasName(s,e)}schema(){return a}toObject(){return{name:e,data:this.data}}};return Object.defineProperty(n,\"name\",{value:e}),n}static Unknown=Hn.create(\"UnknownError\",{message:o,ref:c(o)})}" },
      { name: "sessionErrors", offset: 122244286,
        source: "cg=Hn.create(\"APIError\",{message:o,statusCode:c(Le),isRetryable:z,responseHeaders:c(re(o,o)),responseBody:c(o),metadata:c(re(o,o))}),N0=Hn.create(\"ContextOverflowError\",{message:o,responseBody:c(o)})" },
      { name: "fromError", offset: 122373044,
        source: "function _5(e,t){switch(!0){case(e instanceof DOMException&&e.name===\"AbortError\"):return new DC({message:e.message},{cause:e}).toObject();case Z5.isInstance(e):return e;case pA.isInstance(e):return new eM({providerID:t.providerID,message:e.message},{cause:e}).toObject();case e?.code===\"ECONNRESET\":return new cg({message:\"Connection reset by server\",isRetryable:!0,metadata:{code:e.code??\"\",syscall:e.syscall??\"\",message:e.message??\"\"}},{cause:e}).toObject();case(e instanceof Error&&e.code===\"ZlibError\"):if(t.aborted)return new DC({message:e.message},{cause:e}).toObject();return new cg({message:\"Response decompression failed\",isRetryable:!0,metadata:{code:e.code,message:e.message}},{cause:e}).toObject();case e instanceof u4:return new cg({message:e.message,isRetryable:!0,metadata:{code:e.name,timeoutMs:String(e.ms)}},{cause:e}).toObject();case e instanceof RA:return new cg({message:e.message,isRetryable:!0,metadata:{code:e.name}},{cause:e}).toObject();case Pn.isInstance(e):let r=Qr({providerID:t.providerID,error:e});if(r.type===\"context_overflow\")return new N0({message:r.message,responseBody:r.responseBody},{cause:e}).toObject();return new cg({message:r.message,statusCode:r.statusCode,isRetryable:r.isRetryable,responseHeaders:r.responseHeaders,responseBody:r.responseBody,metadata:r.metadata},{cause:e}).toObject();case e instanceof Error:return new Hn.Unknown({message:Ye(e)},{cause:e}).toObject();default:try{let n=Xr(e);if(n){if(n.type===\"context_overflow\")return new N0({message:n.message,responseBody:n.responseBody},{cause:e}).toObject();return new cg({message:n.message,isRetryable:n.isRetryable,responseBody:n.responseBody},{cause:e}).toObject()}}catch{}return new Hn.Unknown({message:JSON.stringify(e)},{cause:e}).toObject()}}" },
      { name: "retryWords", offset: 125631747,
        source: "var Yc=\"Free usage exceeded, subscribe to Go\",Gc=\"https://opencode.ai/go\",Kc=2000,zc=2,Hc=0.25,Jc=30000,Xc=2147483647,Zc=5,ed=[/429|500|502|503|504|524/i,/rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests/i,/overloaded|service unavailable|service_unavailable|service-unavailable|internal error|internal_error|internal server error|server error|server_error|server-error|provider returned error|provider_returned_error|provider-returned-error/i,/terminated|fetch failed|failed to fetch|network[-_\\s]error|upstream connect|connection error|connection refused|connection lost|socket connection was closed|socket hang up|reset before headers|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout/i,/^timeout$|\\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\\b/i,/try your request again|retry your request|resource exhausted|resource_exhausted/i,/\\btry again (?:later|in\\b)|\\b(?:currently|temporarily) at capacity\\b/i];" },
      { name: "retryable", offset: 125633247,
        source: "function sd(e,t){if(N0.isInstance(e))return;if(cg.isInstance(e)){let i=e.data.statusCode;if(!e.data.isRetryable&&!(i!==void 0&&i>=500)&&!fs(e.data.message)&&!fs(e.data.responseBody))return;if(e.data.responseBody?.includes(\"FreeUsageLimitError\"))return{message:Yc,action:{reason:\"free_tier_limit\",provider:t,title:\"Free limit reached\",message:\"Subscribe to OpenCode Go for reliable access to the best open-source models for $10/month.\",label:\"subscribe\",link:Gc}};if(e.data.responseBody?.includes(\"GoUsageLimitError\")){let a=rd(e.data.responseBody),u=hs(a?.metadata?.workspace),v=hs(a?.metadata?.limitName),E=nd(e.data.responseHeaders?.[\"retry-after\"]),I=Ki(()=>{if(E===void 0)return\"\";let L=Math.max(0,Math.ceil(E)),b=Math.floor(L/86400),y=Math.floor(L%86400/3600),Q=Math.ceil(L%3600/60),r=(ee,te)=>`${ee} ${te}${ee===1?\"\":\"s\"}`;if(b>0)return y>0?`${r(b,\"day\")} ${r(y,\"hour\")}`:r(b,\"day\");if(y>0)return Q>0?`${r(y,\"hour\")} ${r(Q,\"minute\")}`:r(y,\"hour\");return Q>0?r(Q,\"minute\"):\"less than a minute\"}),f=`${v?`${v} usage limit`:\"Usage limit\"} reached. It will reset in ${I}. To continue using this model now, enable usage from your available balance`,k=`https://opencode.ai/workspace/${u}/go`;return{message:`${f} - ${k}`,action:{reason:\"account_rate_limit\",provider:t,title:\"Go limit reached\",message:f,label:\"open settings\",link:k}}}return{message:e.data.message.includes(\"Overloaded\")?\"Provider is overloaded\":e.data.message}}let s=je(e.data)?e.data.message:void 0;if(typeof s!==\"string\")return;let n=s.toLowerCase();if(n.includes(\"too_many_requests\"))return{message:\"Too Many Requests\"};if(n.includes(\"exhausted\")||n.includes(\"unavailable\"))return{message:\"Provider is overloaded\"};if(fs(s))return{message:s};return}function fs(e){return typeof e===\"string\"&&ed.some((t)=>t.test(e))}function hs(e){if(e===void 0||e===null)return\"\";return String(e)}function nd(e){let t=Number.parseFloat(hs(e));if(Number.isNaN(t))return;return t}function rd(e){return Ki(()=>{try{if(typeof e!==\"string\")return;return JSON.parse(e)}catch{return}})}" },
    ],
  },
}

const TARGET = `${process.platform}-${process.arch}`
export const RUNTIME_RETRY = TARGETS[TARGET]?.windows

const key = TARGETS[TARGET] ? TARGET : "darwin-arm64"
const compiled = TARGETS[key]
const runtime = new Function(`${compiled.preamble}
${RUNTIME_PROVIDER_FETCH_TARGETS[key].windows.find((window) => window.name === "providerErrors").source}
${compiled.windows.map((window) => `${window.source};`).join("\n")}
${compiled.postamble}`)()

/** Whether the runtime sends the request again once its stream failed with error, as a provider's fetch threw it. */
export const retriedAfter = (error) => Boolean(runtime.retryable(runtime.fromError(error, { providerID: "nurel", aborted: false }), "nurel"))

/**
 * Whether it does after an HTTP answer it took as an error ({ status, message, body }), as its provider
 * error parser gives it: an APIError of that status, message and body, retryable where the SDK marks it
 * so (408, 409, 429 and 5xx).
 */
export const retriedAnswer = ({ status, message, body }) => Boolean(runtime.retryable(new runtime.APIError({ message, statusCode: status,
  isRetryable: [408, 409, 429].includes(status) || status >= 500, responseBody: body }).toObject(), "nurel"))

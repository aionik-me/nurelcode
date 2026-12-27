// The pinned runtime's own bounds on a provider's fetch (opencode-ai 1.19.4, bin/opencode.exe sha256
// darwin-arm64: 417af53923f3d529759ab85ce3e8dd09116f742efcd332de591d2da6ebae696b,
// linux-x64: 538fcb1b6408c8d4608822acee19f7ff5b3a3eb3383c0633c4f06170857312a7), each window the exact
// bytes at its offset in that target's binary: its provider timeout errors, and the wrapper its SDK
// fetches through (Provider.getSDK sets fetch to Rt/_t of the provider's options). It bounds the whole
// request (timeout) and the wait for headers (headerTimeout), and times each read of an event stream's
// body (chunkTimeout): past it, it aborts the signal it gave the provider's fetch, cancels the body and
// fails the read as a ProviderResponseStreamError ("SSE read timed out"). The runtime's error
// conversion marks that error retryable, as it does a reset connection (ECONNRESET), and the session
// sends the whole request again. A test composes NurelCode's provider fetch under it as the runtime
// does, instead of a model of it; test/watched-silence.test.js checks these bytes against the installed
// pinned runtime.
export const RUNTIME_PROVIDER_FETCH_TARGETS = {
  "darwin-arm64": {
    exports: "return { fetch: Rt, StreamReadError: Mp }",
    windows: [
      { name: "providerErrors", offset: 101478064,
        source: "class uS extends Error{ms;name=\"ProviderHeaderTimeoutError\";constructor(e){super(`Provider response headers timed out after ${e}ms`);this.ms=e}}class Mp extends Error{name=\"ProviderResponseStreamError\";constructor(e,t){super(e,t)}}" },
      { name: "providerFetch", offset: 103932696,
        source: "function fi(e,t,i){if(typeof t!==\"number\"||t<=0)return e;if(!e.body)return e;if(!e.headers.get(\"content-type\")?.includes(\"text/event-stream\"))return e;let o=e.body.getReader(),s=new ReadableStream({async pull(r){let n=await new Promise((d,f)=>{let k=setTimeout(()=>{let u=new Mp(\"SSE read timed out\");i.abort(u),o.cancel(u).catch(()=>{}),f(u)},t);o.read().then((u)=>{clearTimeout(k),d(u)},(u)=>{clearTimeout(k),f(u)})});if(n.done){r.close();return}r.enqueue(n.value)},async cancel(r){i.abort(r),await o.cancel(r)}});return new Response(s,{headers:new Headers(e.headers),status:e.status,statusText:e.statusText})}function gi(e){let t=new AbortController,i=setTimeout(()=>t.abort(new uS(e)),e);return{signal:t.signal,clear:()=>clearTimeout(i)}}function Rt(e){let t=e.fetch,i=e.chunkTimeout??300000,o=e.headerTimeout??300000,s=e.timeout;return async(r,n)=>{let d=t??fetch,f=n??{},k=typeof i===\"number\"&&i>0?new AbortController:void 0,u=o===!1?void 0:o,C=typeof u===\"number\"?gi(u):void 0,F=[];if(f.signal)F.push(f.signal);if(k)F.push(k.signal);if(C)F.push(C.signal);if(s!==void 0&&s!==null&&s!==!1)F.push(AbortSignal.timeout(s));let Q=F.length===0?null:F.length===1?F[0]:AbortSignal.any(F);if(Q)f.signal=Q;let X=await d(r,{...f,timeout:!1}).finally(()=>C?.clear());if(!k)return X;return fi(X,i,k)}}" },
    ],
  },
  "linux-x64": {
    exports: "return { fetch: _t, StreamReadError: RA }",
    windows: [
      { name: "providerErrors", offset: 122318108,
        source: "class u4 extends Error{ms;name=\"ProviderHeaderTimeoutError\";constructor(e){super(`Provider response headers timed out after ${e}ms`);this.ms=e}}class RA extends Error{name=\"ProviderResponseStreamError\";constructor(e,t){super(e,t)}}" },
      { name: "providerFetch", offset: 124772710,
        source: "function fi(e,t,i){if(typeof t!==\"number\"||t<=0)return e;if(!e.body)return e;if(!e.headers.get(\"content-type\")?.includes(\"text/event-stream\"))return e;let a=e.body.getReader(),s=new ReadableStream({async pull(r){let n=await new Promise((d,g)=>{let E=setTimeout(()=>{let u=new RA(\"SSE read timed out\");i.abort(u),a.cancel(u).catch(()=>{}),g(u)},t);a.read().then((u)=>{clearTimeout(E),d(u)},(u)=>{clearTimeout(E),g(u)})});if(n.done){r.close();return}r.enqueue(n.value)},async cancel(r){i.abort(r),await a.cancel(r)}});return new Response(s,{headers:new Headers(e.headers),status:e.status,statusText:e.statusText})}function gi(e){let t=new AbortController,i=setTimeout(()=>t.abort(new u4(e)),e);return{signal:t.signal,clear:()=>clearTimeout(i)}}function _t(e){let t=e.fetch,i=e.chunkTimeout??300000,a=e.headerTimeout??300000,s=e.timeout;return async(r,n)=>{let d=t??fetch,g=n??{},E=typeof i===\"number\"&&i>0?new AbortController:void 0,u=a===!1?void 0:a,w=typeof u===\"number\"?gi(u):void 0,V=[];if(g.signal)V.push(g.signal);if(E)V.push(E.signal);if(w)V.push(w.signal);if(s!==void 0&&s!==null&&s!==!1)V.push(AbortSignal.timeout(s));let Q=V.length===0?null:V.length===1?V[0]:AbortSignal.any(V);if(Q)g.signal=Q;let Y=await d(r,{...g,timeout:!1}).finally(()=>w?.clear());if(!E)return Y;return fi(Y,i,E)}}" },
    ],
  },
}

const TARGET = `${process.platform}-${process.arch}`
export const RUNTIME_PROVIDER_FETCH = RUNTIME_PROVIDER_FETCH_TARGETS[TARGET]?.windows

const compiled = RUNTIME_PROVIDER_FETCH_TARGETS[TARGET] ?? RUNTIME_PROVIDER_FETCH_TARGETS["darwin-arm64"]
const runtime = new Function(`${compiled.windows.map((window) => window.source).join("\n")}\n${compiled.exports}`)()

/** The runtime's error for a stream read past its wait between chunks. */
export const StreamReadError = runtime.StreamReadError

/** A provider's fetch as the runtime calls it, under that provider's options (timeout, headerTimeout, chunkTimeout). */
export const runtimeFetch = (fetch, options) => runtime.fetch({ ...options, fetch })

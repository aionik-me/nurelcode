// Simulate a caller cancelling while the gateway has accepted its body but has
// sent no headers. The signal enters the complete production wrapper chain.
export default async function replayCancelPlugin() {
  return { config(config) {
    Object.values(config.provider ?? {}).forEach((provider) => {
      const transport = provider.options.fetch
      provider.options.fetch = (url, init = {}) => {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 1000)
        return Promise.resolve().then(() => transport(url, { ...init,
          signal: init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal,
        })).finally(() => clearTimeout(timer))
      }
    })
  } }
}

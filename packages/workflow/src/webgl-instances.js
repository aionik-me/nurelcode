// Injected only into managed browser previews and reviews. Some drivers draw
// junk for out-of-range instances without reporting a WebGL error. Inspect a
// bounded sample of instanced draws; never substitute geometry or skip a draw.
export function inspectInstances(proto) {
  if (!proto) return
  const sizes = new Map([[0x1400, 1], [0x1401, 1], [0x1402, 2], [0x1403, 2], [0x1404, 4], [0x1405, 4], [0x1406, 4], [0x140b, 2]])
  function inspect(gl, instances) {
    const slots = gl.getParameter(gl.MAX_VERTEX_ATTRIBS)
    for (let index = 0; index < slots; index++) {
      const attr = name => gl.getVertexAttrib(index, name)
      if (!attr(gl.VERTEX_ATTRIB_ARRAY_ENABLED)) continue
      const divisor = attr(gl.VERTEX_ATTRIB_ARRAY_DIVISOR)
      if (!divisor) continue
      const buffer = attr(gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING)
      const bytes = sizes.get(attr(gl.VERTEX_ATTRIB_ARRAY_TYPE)) * attr(gl.VERTEX_ATTRIB_ARRAY_SIZE)
      if (!buffer || !gl.isBuffer(buffer) || !bytes) continue
      const offset = gl.getVertexAttribOffset(index, gl.VERTEX_ATTRIB_ARRAY_POINTER)
      const stride = attr(gl.VERTEX_ATTRIB_ARRAY_STRIDE) || bytes
      const previous = gl.getParameter(gl.ARRAY_BUFFER_BINDING)
      let size
      try {
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
        size = gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_SIZE)
      } finally {
        gl.bindBuffer(gl.ARRAY_BUFFER, previous)
      }
      if (!Number.isSafeInteger(size)) continue
      const capacity = Math.max(0, Math.floor((size - offset - bytes) / stride) + 1) * divisor
      if (instances <= capacity) continue
      // An enabled slot unused by this shader is harmless.
      const program = gl.getParameter(gl.CURRENT_PROGRAM)
      if (!program) continue
      const count = gl.getProgramParameter(program, gl.ACTIVE_ATTRIBUTES)
      for (let i = 0; i < count; i++) {
        const name = gl.getActiveAttrib(program, i)?.name
        if (name && gl.getAttribLocation(program, name) === index) {
          console.error(`WebGL error: requested ${instances} instances but attribute slot ${index} holds ${capacity}. Match the allocation and draw count, including partial batches.`)
          return true
        }
      }
    }
  }
  for (const [method, count] of [["drawArraysInstanced", 2], ["drawElementsInstanced", 1]]) {
    const original = proto[method]
    let remaining = 12
    const checked = function (...args) {
      const instances = args[method === "drawArraysInstanced" ? 3 : 4]
      if (remaining > 0 && args[count] > 0 && Number.isSafeInteger(instances) && instances > 0) {
        remaining--
        try {
          if (inspect(this, instances)) remaining = 0
        } catch {
          remaining = 0
        }
        if (!remaining && proto[method] === checked) proto[method] = original
      }
      return original.apply(this, args)
    }
    proto[method] = checked
  }
}

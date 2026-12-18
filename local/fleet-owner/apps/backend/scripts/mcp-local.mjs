#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';
import { handleMcpRpcMessage,protocolError,validRequestId } from '../lib/dashboard-backend/mcp-rpc.mjs';

const DASHBOARD_ORIGIN = 'http://127.0.0.1:4187';
const LOCAL_MCP_PATH = '/v1/metric-runs/site-health-local-mcp-v1';
const RESPONSE_BYTES_MAX = 2 * 1024 * 1024;
const REQUEST_LINE_BYTES_MAX = 1024 * 1024;
const MAX_IN_FLIGHT_REQUESTS = 32;
const MAX_PENDING_REQUESTS = 128;
const MAX_QUEUED_RESPONSES = 64;

export function directLoopbackGet(url, requestImpl = httpRequest, { signal, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const options = {
      protocol: 'http:', hostname: '127.0.0.1', port: 4187,
      path: `${url.pathname}${url.search}`, method: 'GET', agent: false,
      headers: { accept: 'application/json' },
      ...(signal ? { signal } : {}),
    };
    let deadline;
    const request = requestImpl(options, (response) => {
      const chunks = [];
      let bytes = 0;
      response.on('error', fail);
      const declaredBytes = Number(response.headers['content-length']);
      if (Number.isFinite(declaredBytes) && declaredBytes > RESPONSE_BYTES_MAX) {
        request.destroy(new Error('Local dashboard response exceeded the 2 MiB limit.'));
        return;
      }
      response.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > RESPONSE_BYTES_MAX) {
          request.destroy(new Error('Local dashboard response exceeded the 2 MiB limit.'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => finish(() => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') })));
    });
    const cleanup = () => {
      if (deadline) clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (complete) => {
      if (settled) return;
      settled = true;
      cleanup();
      complete();
    };
    const fail = (error) => finish(() => reject(error));
    const onAbort = () => request.destroy(Object.assign(new Error('Local dashboard request cancelled.'), { code: 'ABORT_ERR' }));
    request.setTimeout(5_000, () => request.destroy(new Error('Local dashboard request timed out.')));
    request.on('error', fail);
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    deadline = setTimeout(() => request.destroy(new Error('Local dashboard request exceeded its overall deadline.')), timeoutMs);
    request.end();
  });
}

async function readLocal(tool, args, getImpl = directLoopbackGet, requestOptions = {}) {
  const url = new URL(LOCAL_MCP_PATH, DASHBOARD_ORIGIN);
  url.searchParams.set('tool', tool);
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  if (url.origin !== DASHBOARD_ORIGIN || url.pathname !== LOCAL_MCP_PATH) {
    throw new Error('Unsupported local dashboard route.');
  }
  const response = getImpl === directLoopbackGet
    ? await getImpl(url, httpRequest, requestOptions)
    : await getImpl(url, requestOptions);
  if (response.status === 404) throw new Error('Local dashboard does not support the versioned MCP read contract. Restart Site Health with the current backend.');
  if (response.status < 200 || response.status >= 300) throw new Error(`Local Site Health dashboard returned HTTP ${response.status}.`);
  if (response.headers?.['x-site-health-local-mcp-contract'] !== 'site-health.local-mcp.v1'
    || response.headers?.['x-site-health-projection-persistence'] !== 'disabled') {
    throw new Error('Local dashboard did not confirm the versioned non-persisting MCP contract.');
  }
  const text = response.text;
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > RESPONSE_BYTES_MAX) {
    throw new Error('Local dashboard response exceeded the 2 MiB limit.');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Local Site Health dashboard returned invalid JSON.');
  }
}

export async function handleRpcMessage(message,getImpl=directLoopbackGet,requestOptions={}){
  return handleMcpRpcMessage(message,(tool,args,options)=>readLocal(tool,args,getImpl,options),requestOptions);
}

async function writeLine(output, value, isOpen = () => true) {
  if (!isOpen() || output.destroyed || output.writable === false) return false;
  return new Promise((resolve) => {
    let settled = false;
    let returned = false;
    let writeDone = false;
    let drainDone = false;
    let errorTimer;
    const writeDeadline = setTimeout(() => finish(false), 10_000);
    const cleanup = () => {
      output.removeListener('drain', onDrain);
      output.removeListener('close', onClose);
      output.removeListener('finish', onClose);
      output.removeListener('error', onError);
      if (errorTimer) clearImmediate(errorTimer);
      clearTimeout(writeDeadline);
    };
    const finish = (success) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(success && isOpen() && !output.destroyed && output.writable !== false);
    };
    const complete = () => { if (returned && writeDone && drainDone) finish(true); };
    const onDrain = () => { drainDone = true; complete(); };
    const onClose = () => finish(false);
    const onError = () => finish(false);
    const onWrite = (error) => {
      if (error) {
        // Node may emit the corresponding error event on the next tick.
        errorTimer = setImmediate(() => finish(false));
        return;
      }
      writeDone = true;
      complete();
    };
    output.once('close', onClose);
    output.once('finish', onClose);
    output.once('error', onError);
    try {
      const accepted = output.write(`${JSON.stringify(value)}\n`, onWrite);
      returned = true;
      drainDone = accepted;
      if (!accepted) output.once('drain', onDrain);
      complete();
    } catch {
      finish(false);
    }
  });
}

function raceAbort(value, signal) {
  if (!signal) return Promise.resolve(value);
  if (signal.aborted) return Promise.reject(Object.assign(new Error('Request cancelled.'), { name: 'AbortError' }));
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const finish = (complete, result) => {
      if (settled) return;
      settled = true;
      cleanup();
      complete(result);
    };
    const onAbort = () => finish(reject, Object.assign(new Error('Request cancelled.'), { name: 'AbortError' }));
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(value).then((result) => finish(resolve, result), (error) => finish(reject, error));
  });
}

export async function runStdio({ input = process.stdin, output = process.stdout, rpc = handleRpcMessage } = {}) {
  let pending = Buffer.alloc(0);
  let discarding = false;
  let outputOpen = !output.destroyed && output.writable !== false;
  const activeRequests = new Map();
  const requestTasks = new Set();
  const parseErrorTasks = new Set();
  const outputQueue = [];
  const outputSpaceWaiters = [];
  const pendingRequests = [];
  let inFlightRequests = 0;
  let outputWorker = null;
  const abortRequests = () => {
    for (const request of activeRequests.values()) request.controller.abort();
  };
  const settleQueuedOutput = () => {
    for (const queued of outputQueue.splice(0)) queued.resolve(false);
    for (const resolve of outputSpaceWaiters.splice(0)) resolve(false);
  };
  const stopOnOutputFailure = () => {
    if (!outputOpen) return;
    outputOpen = false;
    abortRequests();
    settleQueuedOutput();
    if (!input.destroyed && typeof input.destroy === 'function') input.destroy();
  };
  const enqueueResponse = async (response, signal) => {
    while (outputOpen && outputQueue.length >= MAX_QUEUED_RESPONSES) {
      const available = await new Promise((resolve) => outputSpaceWaiters.push(resolve));
      if (!available) return false;
    }
    if (!outputOpen || output.destroyed || output.writable === false || signal?.aborted) return false;
    const result = new Promise((resolve) => outputQueue.push({ response, resolve, signal }));
    if (!outputWorker) {
      outputWorker = (async () => {
        while (outputOpen && outputQueue.length) {
          const queued = outputQueue.shift();
          outputSpaceWaiters.shift()?.(true);
          if (queued.signal?.aborted) { queued.resolve(false); continue; }
          const written = await writeLine(output, queued.response, () => outputOpen);
          queued.resolve(written);
          if (!written) stopOnOutputFailure();
        }
        settleQueuedOutput();
      })().finally(() => {
        outputWorker = null;
        if (outputOpen && outputQueue.length) enqueueResponseWorker();
      });
    }
    return result;
  };
  const enqueueResponseWorker = () => {
    if (outputWorker || !outputOpen) return;
    outputWorker = (async () => {
      while (outputOpen && outputQueue.length) {
        const queued = outputQueue.shift();
        outputSpaceWaiters.shift()?.(true);
        if (queued.signal?.aborted) { queued.resolve(false); continue; }
        const written = await writeLine(output, queued.response, () => outputOpen);
        queued.resolve(written);
        if (!written) stopOnOutputFailure();
      }
      settleQueuedOutput();
    })().finally(() => {
      outputWorker = null;
      if (outputOpen && outputQueue.length) enqueueResponseWorker();
    });
  };
  const startRequest = (entry) => {
    if (entry.controller.signal.aborted) {
      if (entry.hasId && activeRequests.get(entry.id)?.controller === entry.controller) activeRequests.delete(entry.id);
      return;
    }
    inFlightRequests += 1;
    let task;
    task = (async () => {
      let response;
      try {
        response = await raceAbort(
          Promise.resolve().then(() => rpc(entry.message, directLoopbackGet, { signal: entry.controller.signal, timeoutMs: 10_000 })),
          entry.controller.signal,
        );
      } catch {
        if (!entry.controller.signal.aborted && outputOpen) response = protocolError(entry.hasId ? entry.id : null, -32603, 'Internal error.');
      }
      if (response && !entry.controller.signal.aborted && outputOpen) await enqueueResponse(response, entry.controller.signal);
    })().finally(() => {
      inFlightRequests -= 1;
      if (entry.hasId && activeRequests.get(entry.id)?.controller === entry.controller) activeRequests.delete(entry.id);
      requestTasks.delete(task);
      pumpPendingRequests();
    });
    requestTasks.add(task);
  };
  const pumpPendingRequests = () => {
    while (outputOpen && inFlightRequests < MAX_IN_FLIGHT_REQUESTS && pendingRequests.length) {
      const entry = pendingRequests.shift();
      startRequest(entry);
    }
  };
  const dispatch = (message) => {
    const hasId = message && typeof message === 'object' && Object.hasOwn(message, 'id') && validRequestId(message.id);
    const requestId = hasId ? message.id : undefined;
    if (hasId && activeRequests.has(requestId)) {
      return enqueueResponse(protocolError(requestId, -32600, 'A request with this id is already active.'));
    }
    if (inFlightRequests >= MAX_IN_FLIGHT_REQUESTS && pendingRequests.length >= MAX_PENDING_REQUESTS) {
      return hasId ? enqueueResponse(protocolError(requestId, -32000, 'Too many queued requests.')) : undefined;
    }
    const controller = new AbortController();
    const entry = { message, hasId, id: requestId, controller };
    if (hasId) activeRequests.set(requestId, entry);
    if (inFlightRequests >= MAX_IN_FLIGHT_REQUESTS) {
      pendingRequests.push(entry);
      return;
    }
    startRequest(entry);
  };
  output.on('error', stopOnOutputFailure);
  output.once('close', stopOnOutputFailure);
  output.once('finish', stopOnOutputFailure);
  try {
    if (!outputOpen) { stopOnOutputFailure(); return; }
    for await (const sourceChunk of input) {
      let chunk = sourceChunk;
      if (discarding) {
        const newline = chunk.indexOf(0x0a);
        if (newline === -1) continue;
        chunk = chunk.subarray(newline + 1);
        discarding = false;
      }
      const frame = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let start = 0;
      let newline = frame.indexOf(0x0a, start);
      while (newline !== -1) {
        const line = frame.subarray(start, newline);
        start = newline + 1;
        if (line.length <= REQUEST_LINE_BYTES_MAX && line.length > 0) {
          let message;
          try {
            message = JSON.parse(line.toString('utf8'));
          } catch {
            // Excess malformed frames must not block valid requests or cancellation.
            if (parseErrorTasks.size < MAX_QUEUED_RESPONSES) {
              const task = enqueueResponse(protocolError(null, -32700, 'Parse error.'))
                .finally(() => parseErrorTasks.delete(task));
              parseErrorTasks.add(task);
            }
            newline = frame.indexOf(0x0a, start);
            continue;
          }
          if (message?.method === 'notifications/cancelled' && !Object.hasOwn(message, 'id')) {
            const params = message.params;
            if (message.jsonrpc === '2.0' && params && typeof params === 'object' && !Array.isArray(params) && validRequestId(params.requestId)) {
              const active = activeRequests.get(params.requestId);
              active?.controller.abort();
              const pendingIndex = pendingRequests.findIndex((entry) => entry.id === params.requestId);
              if (pendingIndex !== -1) pendingRequests.splice(pendingIndex, 1);
              if (active?.controller.signal.aborted) activeRequests.delete(params.requestId);
            }
          } else await dispatch(message);
        }
        newline = frame.indexOf(0x0a, start);
      }
      pending = frame.subarray(start);
      if (pending.length > REQUEST_LINE_BYTES_MAX) {
        pending = Buffer.alloc(0);
        discarding = true;
      }
    }
    abortRequests();
    pendingRequests.length = 0;
    activeRequests.clear();
    await Promise.allSettled([...requestTasks]);
  } catch (error) {
    if (outputOpen) throw error;
  } finally {
    abortRequests();
    pendingRequests.length = 0;
    activeRequests.clear();
    await Promise.allSettled([...requestTasks, ...parseErrorTasks]);
    settleQueuedOutput();
    if (outputWorker) await outputWorker;
    output.removeListener('error', stopOnOutputFailure);
    output.removeListener('close', stopOnOutputFailure);
    output.removeListener('finish', stopOnOutputFailure);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await runStdio();

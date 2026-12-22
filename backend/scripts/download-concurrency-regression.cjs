#!/usr/bin/env node
/**
 * 多用户/多文件下载并发故障注入工具（显式运行，不进入默认测试）。
 *
 * 安全约束：URL、Cookie/Authorization 只从环境变量或场景文件读取，本工具绝不在日志/报告中打印。
 *
 * 用法（backend/ 目录）：
 *   TGTC_CONCURRENCY_SCENARIO=/secure/scenario.json node scripts/download-concurrency-regression.cjs
 *   TGTC_CONCURRENCY_SCENARIO='{"scenarios":[...]}' node scripts/download-concurrency-regression.cjs
 *
 * 场景格式：
 * {
 *   "durationSeconds": 60,
 *   "runtimeUrl": "可选：/api/admin/download-runtime 完整地址，用于采样服务端快照",
 *   "runtimeHeaders": { "Cookie": "..." },
 *   "scenarios": [{
 *     "name": "user-a-batch",
 *     "url": "https://host/api/...download?taskTicket=...",
 *     "headers": { "Range": "bytes=0-1048575" },
 *     "concurrency": 8,
 *     "rounds": 10,
 *     "abortRatio": 0.4,
 *     "expectStatus": [200, 206],
 *     "sha256": "可选：完整响应校验值"
 *   }]
 * }
 *
 * 判定：每个场景记录成功/被中止/HTTP 拒绝/校验失败；任一场景的成功率低于
 * minSuccessRatio（默认 0.9）或出现非预期状态码即非零退出。用于预发验证
 * “A 用户施压时 B/C 仍能完成、429/503 结构化退避、无全员断流”。
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const crypto = require('crypto');

function parseConfig() {
  const raw = process.env.TGTC_CONCURRENCY_SCENARIO;
  if (!raw) throw new Error('缺少 TGTC_CONCURRENCY_SCENARIO（文件路径或 JSON 字符串）');
  const text = fs.existsSync(raw) ? fs.readFileSync(raw, 'utf8') : raw;
  const cfg = JSON.parse(text);
  if (!Array.isArray(cfg.scenarios) || cfg.scenarios.length === 0) {
    throw new Error('scenarios 必须为非空数组');
  }
  return cfg;
}

function runOne(scenario, shouldAbort) {
  return new Promise((resolve) => {
    const url = new URL(scenario.url);
    const transport = url.protocol === 'https:' ? https : http;
    const startedAt = Date.now();
    let status = 0;
    let bytes = 0;
    let aborted = false;
    let settled = false;
    const hash = scenario.sha256 ? crypto.createHash('sha256') : null;
    const finish = (outcome, errorCode, hashOk) => {
      if (settled) return;
      settled = true;
      clearTimeout(abortTimer);
      resolve({
        outcome,
        status,
        bytes,
        aborted,
        errorCode: errorCode || null,
        ms: Date.now() - startedAt,
        hashOk,
      });
    };

    const req = transport.request(url, {
      method: 'GET',
      headers: scenario.headers || {},
      rejectUnauthorized: process.env.TGTC_TLS_INSECURE === '1' ? false : true,
    }, (res) => {
      status = res.statusCode || 0;
      const expected = Array.isArray(scenario.expectStatus) ? scenario.expectStatus : [200, 206];
      if (!expected.includes(status)) {
        res.resume();
        finish('http_rejected', `HTTP_${status}`);
        return;
      }
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (hash) hash.update(chunk);
      });
      res.on('end', () => {
        if (!scenario.sha256 || !hash) {
          finish('ok');
          return;
        }
        finish('ok', null, hash.digest('hex') === String(scenario.sha256).toLowerCase());
      });
      res.on('aborted', () => finish('upstream_aborted'));
      res.on('error', (err) => finish('response_error', err.code || err.name));
    });
    req.on('error', (err) => {
      if (aborted) finish('client_aborted');
      else finish('request_error', err.code || err.name);
    });

    let abortTimer = null;
    if (shouldAbort) {
      abortTimer = setTimeout(() => {
        aborted = true;
        req.destroy();
      }, 50 + Math.floor(Math.random() * 900));
    }
    req.end();

    if (scenario.maxBytes && scenario.maxBytes > 0) {
      // maxBytes 由外部 Range 头控制；此处保留字段用于场景自查，不主动截断成功响应。
    }
  });
}

async function sampleRuntime(cfg) {
  if (!cfg.runtimeUrl || typeof fetch !== 'function') return [];
  const samples = [];
  try {
    const res = await fetch(cfg.runtimeUrl, { headers: cfg.runtimeHeaders || {} });
    if (!res.ok) return samples;
    const body = await res.json().catch(() => null);
    const data = body && typeof body === 'object' && 'data' in body ? body.data : body;
    if (data && typeof data === 'object') {
      samples.push({
        at: new Date().toISOString(),
        memory: data.memory || null,
        streams: data.streams || null,
        activeStreams: data.activeStreams,
        streamCapacityRejections: data.streamCapacityRejections,
        reservedRemainingBytes: data.reservedRemainingBytes,
        activeReservations: data.activeReservations,
      });
    }
  } catch { /* 观测采样失败不改变压测判定 */ }
  return samples;
}

async function runScenario(scenario, durationSeconds) {
  const concurrency = Math.max(1, Number(scenario.concurrency) || 1);
  const rounds = Math.max(1, Number(scenario.rounds) || 1);
  const abortRatio = Math.max(0, Math.min(1, Number(scenario.abortRatio) || 0));
  const deadline = Date.now() + Math.max(1, durationSeconds) * 1000;
  const counts = { ok: 0, client_aborted: 0, http_rejected: 0, other: 0, hashFailed: 0 };
  const statuses = {};
  let bytes = 0;

  let nextRound = 0;
  const worker = async () => {
    while (nextRound < rounds && Date.now() < deadline) {
      const round = nextRound++;
      const shouldAbort = abortRatio > 0 && Math.random() < abortRatio;
      const result = await runOne(scenario, shouldAbort);
      bytes += result.bytes;
      statuses[String(result.status || 'ERR')] = (statuses[String(result.status || 'ERR')] || 0) + 1;
      if (result.outcome === 'ok') {
        if (result.hashOk === false) counts.hashFailed++;
        else counts.ok++;
      } else if (result.outcome === 'client_aborted') counts.client_aborted++;
      else if (result.outcome === 'http_rejected') counts.http_rejected++;
      else counts.other++;
      if (round % 10 === 0) process.stdout.write('.');
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  process.stdout.write('\n');
  const total = counts.ok + counts.client_aborted + counts.http_rejected + counts.other + counts.hashFailed;
  const nonAborted = Math.max(1, total - counts.client_aborted);
  const successRatio = counts.ok / nonAborted;
  const minRatio = Number(scenario.minSuccessRatio ?? cfgDefaultMinRatio);
  return {
    name: scenario.name,
    total,
    counts,
    statuses,
    bytes,
    successRatio: Number(successRatio.toFixed(3)),
    passed: successRatio >= minRatio && counts.hashFailed === 0,
  };
}

let cfgDefaultMinRatio = 0.9;

async function main() {
  const cfg = parseConfig();
  cfgDefaultMinRatio = Number(cfg.minSuccessRatio ?? 0.9);
  const durationSeconds = Math.max(1, Number(cfg.durationSeconds) || 30);
  const runtimeBefore = await sampleRuntime(cfg);
  const startedAt = Date.now();
  const results = [];
  // 场景并行执行：A 施压场景与 B/C 健康场景同时运行，验证故障隔离。
  await Promise.all(cfg.scenarios.map(async (scenario) => {
    if (!scenario || !scenario.name || !scenario.url) throw new Error('每个场景必须包含 name 与 url');
    if (!/^https?:\/\//.test(scenario.url)) throw new Error(`场景 ${scenario.name} 的 url 必须是 http(s)`);
    console.log(`[场景开始] ${scenario.name} concurrency=${scenario.concurrency || 1} rounds=${scenario.rounds || 1}`);
    const result = await runScenario(scenario, durationSeconds);
    results.push(result);
    console.log(`[场景结束] ${scenario.name} passed=${result.passed} ratio=${result.successRatio} ok=${result.counts.ok} rejected=${result.counts.http_rejected} aborted=${result.counts.client_aborted}`);
  }));
  const runtimeAfter = await sampleRuntime(cfg);
  const summary = {
    startedAt: new Date(startedAt).toISOString(),
    elapsedMs: Date.now() - startedAt,
    results,
    runtimeBefore,
    runtimeAfter,
  };
  if (cfg.report) fs.writeFileSync(cfg.report, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({
    elapsedMs: summary.elapsedMs,
    scenarios: results.map(r => ({ name: r.name, passed: r.passed, successRatio: r.successRatio, statuses: r.statuses, counts: r.counts })),
  }, null, 2));
  if (results.some(r => !r.passed)) process.exitCode = 1;
}

main().catch((error) => {
  console.error('[下载并发回归失败]', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

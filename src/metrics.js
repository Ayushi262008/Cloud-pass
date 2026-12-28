'use strict';

class MetricsRegistry {
  constructor(instanceId) {
    this.instanceId = instanceId;
    this.startedAt = Date.now();
    this.totalRequests = 0;
    this.activeConnections = 0;
    this.statusCounts = new Map();
    this.routeCounts = new Map();
    this.latencyBucketsMs = [5, 15, 30, 50, 100, 250, 500, 1000, 2500];
    this.bucketCounts = new Array(this.latencyBucketsMs.length + 1).fill(0);
    this.latencySumMs = 0;
    this.recentSamples = [];
    this.maxRecentSamples = 500;
    this.bookingsTotal = 0;
    this.verificationsTotal = 0;
    this.verificationFailuresTotal = 0;
    this.priceTamperBlocksTotal = 0;
    this.rateLimitBlocksTotal = 0;
    this.tokenRotationsTotal = 0;
    this.requestTimestamps = [];
  }

  onRequestStart() {
    this.activeConnections += 1;
  }

  onRequestFinish({ method, routeKey, statusCode, durationMs }) {
    this.activeConnections = Math.max(0, this.activeConnections - 1);
    this.totalRequests += 1;
    const now = Date.now();
    this.requestTimestamps.push(now);
    const cutoff = now - 60_000;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0] < cutoff) {
      this.requestTimestamps.shift();
    }

    const statusKey = String(statusCode);
    this.statusCounts.set(statusKey, (this.statusCounts.get(statusKey) || 0) + 1);

    const rk = `${method} ${routeKey}`;
    this.routeCounts.set(rk, (this.routeCounts.get(rk) || 0) + 1);

    this.latencySumMs += durationMs;
    let placed = false;
    for (let i = 0; i < this.latencyBucketsMs.length; i += 1) {
      if (durationMs <= this.latencyBucketsMs[i]) {
        this.bucketCounts[i] += 1;
        placed = true;
        break;
      }
    }
    if (!placed) {
      this.bucketCounts[this.latencyBucketsMs.length] += 1;
    }

    this.recentSamples.push(durationMs);
    if (this.recentSamples.length > this.maxRecentSamples) {
      this.recentSamples.shift();
    }
  }

  percentile(p) {
    if (this.recentSamples.length === 0) return 0;
    const sorted = [...this.recentSamples].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return Number(sorted[idx].toFixed(2));
  }

  getSnapshot() {
    const uptimeSeconds = Math.floor((Date.now() - this.startedAt) / 1000);
    const now = Date.now();
    const recent10s = this.requestTimestamps.filter((ts) => ts >= now - 10_000).length;
    const rps = Number((recent10s / 10).toFixed(2));
    const avgLatencyMs =
      this.totalRequests > 0 ? Number((this.latencySumMs / this.totalRequests).toFixed(2)) : 0;

    let error5xx = 0;
    let error4xx = 0;
    for (const [code, count] of this.statusCounts.entries()) {
      if (code.startsWith('5')) error5xx += count;
      if (code.startsWith('4')) error4xx += count;
    }

    const mem = process.memoryUsage();
    const memRssMb = Number((mem.rss / (1024 * 1024)).toFixed(1));
    const memHeapMb = Number((mem.heapUsed / (1024 * 1024)).toFixed(1));
    const cpuLoadEstimate = Math.min(
      100,
      Number((rps * 2.2 + this.activeConnections * 4.5 + (memHeapMb / 512) * 18).toFixed(1))
    );

    return {
      instanceId: this.instanceId,
      uptimeSeconds,
      totalRequests: this.totalRequests,
      requestsPerSecond: rps,
      activeConnections: this.activeConnections,
      avgLatencyMs,
      p50LatencyMs: this.percentile(50),
      p95LatencyMs: this.percentile(95),
      p99LatencyMs: this.percentile(99),
      error4xx,
      error5xx,
      memoryRssMb: memRssMb,
      memoryHeapMb: memHeapMb,
      cpuLoadEstimate,
      bookingsTotal: this.bookingsTotal,
      verificationsTotal: this.verificationsTotal,
      verificationFailuresTotal: this.verificationFailuresTotal,
      priceTamperBlocksTotal: this.priceTamperBlocksTotal,
      rateLimitBlocksTotal: this.rateLimitBlocksTotal,
      tokenRotationsTotal: this.tokenRotationsTotal,
    };
  }

  toPrometheusText() {
    const snap = this.getSnapshot();
    const lines = [
      '# HELP cloudpass_http_requests_total Total HTTP requests handled by this instance.',
      '# TYPE cloudpass_http_requests_total counter',
    ];
    for (const [code, count] of this.statusCounts.entries()) {
      lines.push(
        `cloudpass_http_requests_total{instance="${this.instanceId}",status="${code}"} ${count}`
      );
    }

    lines.push(
      '# HELP cloudpass_active_connections Currently active HTTP connections.',
      '# TYPE cloudpass_active_connections gauge',
      `cloudpass_active_connections{instance="${this.instanceId}"} ${snap.activeConnections}`,
      '# HELP cloudpass_http_request_duration_ms Request latency histogram in milliseconds.',
      '# TYPE cloudpass_http_request_duration_ms histogram'
    );

    let cumulative = 0;
    for (let i = 0; i < this.latencyBucketsMs.length; i += 1) {
      cumulative += this.bucketCounts[i];
      lines.push(
        `cloudpass_http_request_duration_ms_bucket{instance="${this.instanceId}",le="${this.latencyBucketsMs[i]}"} ${cumulative}`
      );
    }
    cumulative += this.bucketCounts[this.latencyBucketsMs.length];
    lines.push(
      `cloudpass_http_request_duration_ms_bucket{instance="${this.instanceId}",le="+Inf"} ${cumulative}`,
      `cloudpass_http_request_duration_ms_sum{instance="${this.instanceId}"} ${this.latencySumMs.toFixed(2)}`,
      `cloudpass_http_request_duration_ms_count{instance="${this.instanceId}"} ${this.totalRequests}`,
      '# HELP cloudpass_bookings_total Total bus passes booked.',
      '# TYPE cloudpass_bookings_total counter',
      `cloudpass_bookings_total{instance="${this.instanceId}"} ${snap.bookingsTotal}`,
      '# HELP cloudpass_verifications_total Total pass verification attempts.',
      '# TYPE cloudpass_verifications_total counter',
      `cloudpass_verifications_total{instance="${this.instanceId}"} ${snap.verificationsTotal}`,
      '# HELP cloudpass_security_blocks_total Blocked security events (tampering, forged QR, rate limits).',
      '# TYPE cloudpass_security_blocks_total counter',
      `cloudpass_security_blocks_total{instance="${this.instanceId}",type="price_tamper"} ${snap.priceTamperBlocksTotal}`,
      `cloudpass_security_blocks_total{instance="${this.instanceId}",type="invalid_qr"} ${snap.verificationFailuresTotal}`,
      `cloudpass_security_blocks_total{instance="${this.instanceId}",type="rate_limit"} ${snap.rateLimitBlocksTotal}`,
      '# HELP cloudpass_process_resident_memory_mb Resident set size in MB.',
      '# TYPE cloudpass_process_resident_memory_mb gauge',
      `cloudpass_process_resident_memory_mb{instance="${this.instanceId}"} ${snap.memoryRssMb}`,
      '# HELP cloudpass_uptime_seconds Process uptime in seconds.',
      '# TYPE cloudpass_uptime_seconds gauge',
      `cloudpass_uptime_seconds{instance="${this.instanceId}"} ${snap.uptimeSeconds}`
    );

    return lines.join('\n') + '\n';
  }
}

module.exports = MetricsRegistry;

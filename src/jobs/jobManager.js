import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

class JobManager extends EventEmitter {
  constructor() {
    super();
    this.jobs = new Map();
    this.controllers = new Map();
  }

  createJob(meta) {
    const id = crypto.randomBytes(6).toString('hex');
    const job = {
      id,
      status: 'queued', // 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
      createdAt: Date.now(),
      updatedAt: Date.now(),
      progress: { phase: 'queued', percent: 0, message: 'Queued...' },
      meta,
      result: null,
      error: null
    };
    this.jobs.set(id, job);
    this.controllers.set(id, new AbortController());
    return job;
  }

  getJob(id) {
    return this.jobs.get(id) || null;
  }

  getSignal(id) {
    return this.controllers.get(id)?.signal || null;
  }

  updateProgress(id, progress) {
    const job = this.jobs.get(id);
    if (!job) return;
    job.status = 'running';
    job.updatedAt = Date.now();
    job.progress = { ...job.progress, ...progress };
    this.emit(`job:${id}`, { type: 'progress', job });
  }

  completeJob(id, result) {
    const job = this.jobs.get(id);
    if (!job) return;
    job.status = 'completed';
    job.updatedAt = Date.now();
    job.progress = { phase: 'done', percent: 100, message: 'Completed!' };
    job.result = result;
    this.controllers.delete(id);
    this.emit(`job:${id}`, { type: 'done', job });
  }

  failJob(id, err) {
    const job = this.jobs.get(id);
    if (!job) return;
    const isCancel = err?.message?.includes('cancelled');
    job.status = isCancel ? 'cancelled' : 'failed';
    job.updatedAt = Date.now();
    job.error = err?.message || String(err);
    this.controllers.delete(id);
    this.emit(`job:${id}`, { type: isCancel ? 'cancelled' : 'error', job });
  }

  cancelJob(id) {
    const ctrl = this.controllers.get(id);
    const job = this.jobs.get(id);
    if (!ctrl || !job) return false;
    ctrl.abort();
    job.status = 'cancelled';
    job.updatedAt = Date.now();
    this.emit(`job:${id}`, { type: 'cancelled', job });
    return true;
  }

  listJobs() {
    return Array.from(this.jobs.values()).sort((a, b) => b.createdAt - a.createdAt);
  }
}

export const jobManager = new JobManager();

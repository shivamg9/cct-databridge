'use strict';
// The batch cannot go on and trying again will not help: it becomes STOPPED with this message.
class StopBatch extends Error {}
// The same, for a file that is damaged or not what it claims to be.
class UnreadableFile extends StopBatch {}
// Another worker has taken this job over; this one leaves without writing anything more.
class LeaseLost extends Error { constructor() { super('The job was taken over by another worker.'); } }
// A refusal to show to the person who asked.
class EtlError extends Error { constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; } }

module.exports = { StopBatch, UnreadableFile, LeaseLost, EtlError };

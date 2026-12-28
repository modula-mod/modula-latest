import {diagnosticBindings, diagnosticLogEntry, diagnosticRedaction} from '@modula/greenfield-contracts'
import pino, {type DestinationStream} from 'pino'
import type {WorkerConfig} from '../config.js'

export function createLogger(config: Pick<WorkerConfig, 'logLevel' | 'workerId'>, stream?: DestinationStream) {
  return pino({
    level: config.logLevel,
    base: {service: 'modula-worker', workerId: config.workerId},
    formatters: {bindings: diagnosticBindings},
    redact: diagnosticRedaction(),
    hooks: {
      logMethod(args, method) {
        const [record, message] = diagnosticLogEntry(args)
        method.call(this, record, message)
      },
    },
  }, stream ?? process.stdout)
}

export type WorkerLogger = ReturnType<typeof createLogger>

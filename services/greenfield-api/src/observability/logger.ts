import {diagnosticBindings, diagnosticLogEntry, diagnosticRedaction} from '@modula/greenfield-contracts'
import pino from 'pino'
import type {AppConfig} from '../config/index.js'

export function apiLoggerOptions(config: Pick<AppConfig, 'logLevel'>) {
  return {
    level: config.logLevel,
    formatters: {bindings: diagnosticBindings},
    redact: diagnosticRedaction(),
    hooks: {
      logMethod(args: unknown[], method: (record: object, message: string) => void) {
        const [record, message] = diagnosticLogEntry(args)
        method.call(this, record, message)
      },
    },
    // Keep the template selected above instead of Fastify's raw URL fields.
    serializers: {
      req: (value: {method?: string; route?: string}) => ({method: value.method, route: value.route}),
    },
  }
}

export function createLogger(config: AppConfig) {
  return pino(apiLoggerOptions(config))
}

/**
 * The host context a generated plugin receives. The host owns
 * dedupe (hasProcessed / markProcessed, keyed on eventId) and the
 * record store; the plugin only ever acts through this context.
 */
export type ForgePluginContext = {
  hasProcessed(eventId: string): Promise<boolean>
  markProcessed(eventId: string): Promise<void>
  listRecords(moduleId: string, collection: string, query: Record<string, unknown>): Promise<Array<Record<string, unknown>>>
  updateRecord(moduleId: string, collection: string, recordId: unknown, patch: Record<string, unknown>): Promise<void>
  createRecord(moduleId: string, collection: string, record: Record<string, unknown>): Promise<void>
  deleteRecord(moduleId: string, collection: string, recordId: unknown): Promise<void>
  appendAudit(moduleId: string, entry: Record<string, unknown>): Promise<void>
}

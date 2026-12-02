import * as fs from 'node:fs'
import * as path from 'node:path'
import Ajv2020 from 'ajv/dist/2020'
import addFormats from 'ajv-formats'
import { parse } from 'yaml'

/** The upload contract, parsed. */
export const contract = parse(fs.readFileSync(path.join(__dirname, '..', '..', 'openapi', 'ingest.yaml'), 'utf8')) as {
  info: { version: string }
  paths: Record<string, Record<string, any>>
  components: { schemas: Record<string, unknown> }
}

// strict: false — OpenAPI schemas carry keywords like `example` that are not JSON Schema.
const ajv = new Ajv2020({ strict: false, allErrors: true })
addFormats(ajv)
ajv.addSchema({ $id: 'ingest', components: contract.components })

/** Validator for one component schema (IngestRequest, Record, IngestResponse, …). */
export function validator(name: string) {
  const v = ajv.getSchema(`ingest#/components/schemas/${name}`)
  if (!v) throw new Error(`no schema ${name}`)
  return (data: unknown): string | null => (v(data) ? null : ajv.errorsText(v.errors))
}

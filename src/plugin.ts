import type { Plugin, ServerAPI } from '@signalk/server-api'
import { parseConfig, PLUGIN_DESCRIPTION, schema, uiSchema } from './config'

export const PLUGIN_ID = 'signalk-tellwind'
export const PLUGIN_NAME = 'Tellwind Logger'

/**
 * Signal K plugin factory. Signal K calls this with the server API and expects
 * a Plugin object back.
 */
export function createPlugin(app: ServerAPI): Plugin {
  const plugin: Plugin = {
    id: PLUGIN_ID,
    name: PLUGIN_NAME,
    description: PLUGIN_DESCRIPTION,
    schema: () => schema,
    uiSchema: () => uiSchema,

    start(rawConfig: object) {
      const { errors, warnings } = parseConfig(rawConfig)
      if (errors.length > 0) {
        app.setPluginError(`Not running: ${errors.join('; ')}`)
        return
      }
      // Phase 0: sampling, queue and upload are wired in later phases.
      const note = warnings.length > 0 ? ` (warning: ${warnings.join('; ')})` : ''
      app.setPluginStatus(`Started${note}`)
    },

    stop() {
      // Nothing to clean up yet.
    },
  }
  return plugin
}

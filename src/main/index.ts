import { app, BrowserWindow, dialog, protocol, safeStorage, session, shell } from 'electron'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { emitIpcEvent, registerIpcHandlers } from './ipc/register'
import {
  attachExportSessionCleanup,
  createExportSessionServices,
  createIpcHandlers,
  type ExportSessionServices
} from './ipc/handlers'
import { isAllowedExternalUrl } from './ipc/external-links'
import { createMediaProtocolHandler } from './media/protocol'
import { bootstrapApp, type AppServices } from './services/bootstrap'
import { CompositionHtmlService } from './services/campaign/composition-html'
import { isCaptureWindow } from './export/campaign/html-capture'
import { seedDesignFixture, type DesignSeedFiles } from './services/campaign/design-seed'
import { AppError } from '@shared/ipc/envelope'

// Registered before app ready as required for stream and Range support.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'falmm-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      // fetch() from the app origin is cross-origin to this scheme; the
      // handler answers with Access-Control-Allow-Origin (RF-EDIT W0 gate D —
      // mediabunny reads media via fetch/Range, not <video> elements).
      corsEnabled: true
    }
  }
])

const isDev = !app.isPackaged

const CSP = [
  "default-src 'self'",
  // Dev only: Vite's react-refresh preamble is an inline script, and HMR
  // connects over ws. Production stays strict.
  // 'wasm-unsafe-eval' is required to compile WebAssembly (the editor's wgpu
  // compositor, RF-EDIT W0+); it permits wasm compilation only, not JS eval.
  // blob: is required by signalsmith-stretch (W10f retime): it registers its
  // AudioWorklet module via URL.createObjectURL, and worklet module loads are
  // governed by script-src.
  isDev
    ? "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:"
    : "script-src 'self' 'wasm-unsafe-eval' blob:",
  // Tailwind injects inline styles; media/img come from the app and falmm-media
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' falmm-media: data: blob:",
  "media-src 'self' falmm-media:",
  // connect-src falmm-media: lets mediabunny fetch() media over the protocol
  // (media-src only covers <video>/<audio> elements).
  isDev ? "connect-src 'self' falmm-media: ws://localhost:*" : "connect-src 'self' falmm-media:",
  // falmm-media: serves the bundled font set (falmm-media://font/…, RF-EDIT W8).
  "font-src 'self' falmm-media:",
  // HyperFrames master previews: sandboxed iframes on falmm-media://comp/…
  // (they carry their own stricter CSP, see composition-html.ts).
  "frame-src falmm-media:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join('; ')

function createMainWindow(
  exportSessions: ExportSessionServices,
  services: AppServices
): BrowserWindow {
  const window = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    backgroundColor: '#0a0a0c',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      // HyperFrames previews start audio from postMessage, not a gesture
      // inside the (sandboxed) iframe.
      autoplayPolicy: 'no-user-gesture-required'
    }
  })

  let closeApproved = false
  let closePending = false
  window.on('close', (event) => {
    if (closeApproved) return
    event.preventDefault()
    if (closePending) return
    closePending = true
    const requestId = services.closeRequests.request((saved) => {
      if (!saved) {
        closePending = false
        return
      }
      void (async () => {
        const projectId = services.projectSession.openProjectId()
        try {
          if (projectId) {
            await services.work.suspendAndDrain(projectId)
            await services.characterSheet.drainProject(projectId)
            await services.generation.suspendAndDrain(projectId)
            await services.work.drainProject(projectId)
          }
          await Promise.all([
            exportSessions.exportFileWriter.disposeAll(),
            exportSessions.renderPipe.disposeAll()
          ])
          services.projectSession.close()
          closeApproved = true
          window.close()
        } catch (error) {
          closePending = false
          if (projectId) {
            services.work.resume(projectId)
            services.generation.resume(projectId)
          }
          emitIpcEvent(
            'closeDeferred',
            {
              message: error instanceof Error ? error.message : String(error)
            },
            window
          )
        }
      })()
    })
    emitIpcEvent('closeRequested', { requestId }, window)
  })

  window.once('ready-to-show', () => window.show())

  // External links: open allowlisted URLs in the default browser, block the rest.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(process.env['ELECTRON_RENDERER_URL'] ?? 'file://')) {
      event.preventDefault()
      if (isAllowedExternalUrl(url)) void shell.openExternal(url)
    }
  })

  attachExportSessionCleanup(window.webContents, exportSessions, services.logger)

  if (process.env['ELECTRON_RENDERER_URL']) {
    void window.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void window.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  }

  return window
}

// Campaign Maker is a clone of fal Movie Maker and must never share its
// Electron profile, single-instance lock or workspace. Name and profile are set
// explicitly before ready/lock; the inherited FALMM_WORKSPACE_ROOT override is
// deliberately ignored so a Movie Maker shell environment cannot redirect us.
app.setName('fal Campaign Maker')
if (process.env['FALMM_WORKSPACE_ROOT']) {
  console.warn('Ignoring FALMM_WORKSPACE_ROOT (Movie Maker); use CAMPAIGN_MAKER_WORKSPACE_ROOT')
}
const workspaceOverride = process.env['CAMPAIGN_MAKER_WORKSPACE_ROOT']?.trim() || undefined
{
  const profile = workspaceOverride
    ? join(resolve(workspaceOverride), '.fal-campaign-maker', 'electron')
    : join(app.getPath('appData'), 'fal Campaign Maker')
  const sessionData = join(profile, 'session')
  mkdirSync(sessionData, { recursive: true })
  app.setPath('userData', profile)
  app.setPath('sessionData', sessionData)
}

const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows().filter((w) => !isCaptureWindow(w))
    if (window) {
      if (window.isMinimized()) window.restore()
      window.focus()
    }
  })

  void app.whenReady().then(() => {
    let services: AppServices
    try {
      services = bootstrapApp({
        isPackaged: app.isPackaged,
        repoRoot: app.getAppPath(),
        workspaceRoot: workspaceOverride,
        resourcesPath: process.resourcesPath,
        fixturesDir: join(
          app.isPackaged ? process.resourcesPath : app.getAppPath(),
          'resources/catalog-seed'
        ),
        safeStorage
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      dialog.showErrorBox('fal Campaign Maker failed to start', message)
      app.quit()
      return
    }

    // Validation failures carry no service message and were invisible in the
    // log — a renderer sending a bad payload looked like nothing happened.
    const exportSessions = createExportSessionServices()
    registerIpcHandlers(
      createIpcHandlers(services, exportSessions),
      (channel, error) => {
        if (error.code === 'INVALID_INPUT' || error.code === 'INVALID_OUTPUT') {
          services.logger.warn(`IPC ${channel}: ${error.message}`, { details: error.details })
        }
      },
      services.work
    )

    const compositions = new CompositionHtmlService({
      hasAudio: (projectId, revisionId) => services.media.revisionHasAudio(projectId, revisionId),
      documentRevision: (projectId, documentId, revision) => {
        try {
          return services.campaigns.context(projectId).store.getDocumentRevision(documentId, revision).doc
        } catch (error) {
          // Closed project, no campaign, unknown revision: all just "not found" to a frame.
          if (error instanceof AppError) throw new AppError('NOT_FOUND', error.message)
          throw error
        }
      },
      isBrandFont: (revisionId) => {
        try {
          services.campaigns.brandFontFile(revisionId)
          return true
        } catch {
          return false
        }
      },
      hyperframesDir: join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'resources/hyperframes')
    })
    protocol.handle('falmm-media', createMediaProtocolHandler({ ...services, compositions }))

    // DEV / QA only: the Playwright harness seeds HyperFrames design masters
    // through the normal ingest (scripts/qa-html-player.mjs). Never set in
    // packaged use; not reachable from the renderer.
    if (process.env['CAMPAIGN_MAKER_QA_HOOKS'] === '1') {
      ;(globalThis as Record<string, unknown>)['__cmQa'] = {
        seedDesignFixture: (files: DesignSeedFiles) => seedDesignFixture(services, files),
        authorize: (dir: string) => services.pathAuthorizer.addRoot(dir),
        campaigns: services.campaigns
      }
    }

    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      // Compiled HyperFrames previews keep their own (stricter) policy.
      if (details.url.startsWith('falmm-media://comp/')) {
        callback({ responseHeaders: details.responseHeaders })
        return
      }
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [CSP]
        }
      })
    })

    createMainWindow(exportSessions, services)
    services.logger.info('Main window created')

    // The hidden HyperFrames capture window never counts as an app window.
    app.on('before-quit', () => services.htmlCapture.dispose())
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().filter((w) => !isCaptureWindow(w)).length === 0) {
        createMainWindow(exportSessions, services)
        services.logger.info('Main window created')
      }
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}

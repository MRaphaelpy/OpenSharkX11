// ble-bridge.js — Web Bluetooth GATT bridge for Attack Shark X11 on Windows
// This module runs in the renderer process and uses navigator.bluetooth
// to communicate with the mouse's BLE GATT characteristics.
//
// GATT service/characteristic UUIDs (from the Linux BLE driver):
//   Service:  0xFEE0   — vendor config service
//   fee3:     write command channel
//   fee4:     read/notify response channel (battery, DPI, ACKs)
//   Service:  0xFFC0   — battery poll service
//   ffc2:     write trigger for battery notification

const FEE0_SERVICE = 0xfee0
const FEE3_UUID = '0000fee3-0000-1000-8000-00805f9b34fb'
const FEE4_UUID = '0000fee4-0000-1000-8000-00805f9b34fb'
const FFC0_SERVICE = 0xffc0
const FFC2_UUID = 'f000ffc2-0451-4000-b000-000000000000'

let gattServer = null
let fee3Char = null
let fee4Char = null
let ffc2Char = null
let bleDevice = null

function log(...args) {
  const msg = args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')
  console.log('[ble-bridge]', msg)
  if (window.api?.bleLog) window.api.bleLog('[ble-bridge] ' + msg)
}
function err(...args) {
  const msg = args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')
  console.error('[ble-bridge]', msg)
  if (window.api?.bleLog) window.api.bleLog('[ble-bridge] ERROR: ' + msg)
}

/**
 * Connect to the Attack Shark X11 via Web Bluetooth.
 * Must be called from a user gesture context.
 */
export async function bleConnect() {
  log('Requesting BLE device...')
  
  try {
    // Request the device — filter by vendor service UUID
    // We also request the battery poll service as optional
    bleDevice = await navigator.bluetooth.requestDevice({
      filters: [{ services: [FEE0_SERVICE] }],
      optionalServices: [FFC0_SERVICE],
    })

    log('Device selected: ' + (bleDevice.name || 'unknown'))

    // Watch for disconnect
    bleDevice.addEventListener('gattserverdisconnected', () => {
      err('Device disconnected')
      cleanup('gattserverdisconnected event')
      if (window.api?.bleDisconnected) window.api.bleDisconnected()
    })

    // Connect to GATT server
    gattServer = await bleDevice.gatt.connect()
    log('GATT connected')

    // Get fee0 service and characteristics
    const fee0Service = await gattServer.getPrimaryService(FEE0_SERVICE)
    fee3Char = await fee0Service.getCharacteristic(FEE3_UUID)
    fee4Char = await fee0Service.getCharacteristic(FEE4_UUID)
    log('fee3 (write) and fee4 (read) found')

    // Subscribe to fee4 notifications
    await fee4Char.startNotifications()
    fee4Char.addEventListener('characteristicvaluechanged', onFee4Notification)
    log('fee4 notifications started')

    // Try to get ffc2 for battery polling (optional)
    try {
      const ffc0Service = await gattServer.getPrimaryService(FFC0_SERVICE)
      ffc2Char = await ffc0Service.getCharacteristic(FFC2_UUID)
      log('ffc2 (battery trigger) found')
    } catch {
      err('ffc2 not found (battery polling may not work)')
      ffc2Char = null
    }

    // Notify main process that BLE is ready
    if (window.api?.bleReady) window.api.bleReady()
    return true

  } catch (e) {
    err('Connection failed: ' + (e.message || String(e)))
    cleanup('connection error')
    if (window.api?.bleFailed) window.api.bleFailed(e.message || String(e))
    return false
  }
}

/**
 * Write a buffer to the fee3 command characteristic.
 * @param {number[]} data - Array of bytes to write
 */
export async function bleWrite(data) {
  if (!fee3Char) {
    const errorMsg = 'BLE not connected (fee3 not available)'
    err(errorMsg)
    if (window.api?.bleWriteError) window.api.bleWriteError(errorMsg)
    return false
  }

  try {
    const buf = new Uint8Array(data)
    await fee3Char.writeValueWithoutResponse(buf)
    if (window.api?.bleWriteDone) window.api.bleWriteDone()
    return true
  } catch (e) {
    err('Write failed: ' + (e.message || String(e)))
    if (window.api?.bleWriteError) window.api.bleWriteError(e.message || String(e))
    return false
  }
}

/**
 * Trigger a battery notification by writing to ffc2.
 */
export async function blePollBattery() {
  if (!ffc2Char) return
  try {
    await ffc2Char.writeValueWithoutResponse(new Uint8Array([0x05, 0x0f, 0x01]))
  } catch (e) {
    err('Battery poll failed: ' + e.message)
  }
}

/**
 * Disconnect BLE GATT.
 */
export function bleDisconnect() {
  cleanup('bleDisconnect call')
}

// ── Internal ──

function onFee4Notification(event) {
  const value = event.target.value
  if (!value || value.byteLength < 3) return

  const data = new Uint8Array(value.buffer)

  // Battery notification: 55 40 01 <pct>
  if (data[0] === 0x55 && data[1] === 0x40 && data[2] === 0x01 && data.byteLength >= 4) {
    const pct = data[3]
    log('Battery: ' + pct + '%')
    if (window.api?.bleBattery) window.api.bleBattery(pct)
    return
  }

  // DPI stage change: 55 10 <stage 1-6>
  if (data[0] === 0x55 && data[1] === 0x10 && data.byteLength >= 3) {
    const stage = data[2]
    if (stage >= 1 && stage <= 6) {
      log('DPI stage: ' + stage)
      if (window.api?.bleDpiStage) window.api.bleDpiStage(stage - 1) // 0-indexed
    }
    return
  }

  // ACK or unknown
}

function cleanup(reason = 'unknown') {
  log(`cleanup triggered. Reason: ${reason}`)
  if (fee4Char) {
    try {
      fee4Char.removeEventListener('characteristicvaluechanged', onFee4Notification)
      fee4Char.stopNotifications().catch(() => {})
    } catch {}
  }
  if (gattServer?.connected) {
    try { gattServer.disconnect() } catch {}
  }
  fee3Char = null
  fee4Char = null
  ffc2Char = null
  gattServer = null
  bleDevice = null
}

// ── Auto Initialization & IPC Binding ──
export function initBleBridge() {
  if (typeof window !== 'undefined' && window.api) {
    log('Initializing BLE Bridge listeners...')
    window.api.onBleConnect(async () => {
      log('IPC command: ble:connect received')
      await bleConnect()
    })
    window.api.onBleWrite(async (data) => {
      log('IPC command: ble:write received, len: ' + data.length)
      await bleWrite(data)
    })
    window.api.onBleDisconnect(() => {
      log('IPC command: ble:disconnect received')
      cleanup('IPC ble:disconnect')
    })
  }
}



import { EventEmitter } from 'node:events'
import { ipcMain } from 'electron'
import { ControlTransferError, DeviceError, DriverError, TimeoutError } from '../errors.js'
import { CustomMacroBuilder, type CustomMacroBuilderOptions, MacroMode } from '../protocols/CustomMacroBuilder.js'
import { DpiBuilder, type DpiBuilderOptions } from '../protocols/DpiBuilder.js'
import { type MacroBuilderOptions, MacrosBuilder } from '../protocols/MacrosBuilder.js'
import { PollingRateBuilder, type Rate } from '../protocols/PollingRateBuilder.js'
import { UserPreferencesBuilder, type UserPreferencesBuilderOptions } from '../protocols/UserPreferencesBuilder.js'
import {
	ConnectionMode,
	type ControlTransferIn,
	type ControlTransferOptions,
	type ControlTransferOut,
	type Logger,
} from '../types.js'
import { delay } from '../utils/delay.js'
import { ConsoleLogger } from '../logger/index.js'

// We reference a global getter/setter to interact with the active BrowserWindow
let getActiveWindow: () => any = () => null

export function setBleActiveWindowGetter(fn: () => any) {
	getActiveWindow = fn
}

export interface AttackSharkX11WinBLEEvents {
	batteryChange: [battery: number]
	dpiStageChange: [stage: number]
	error: [error: Error]
}

/**
 * Windows BLE driver bridge for the Attack Shark X11 mouse.
 * Communicates with the renderer's Web Bluetooth API via Electron IPC.
 */
export class AttackSharkX11WinBLE extends EventEmitter<AttackSharkX11WinBLEEvents> {
	public readonly productId: number
	public readonly delayMs: number
	private isOpen: boolean = false
	private lastBattery: number = -1
	private logger: Logger
	private readonly connectionMode_: ConnectionMode
	
	// Pending callbacks for async IPC operations
	private connectResolve: (() => void) | null = null
	private connectReject: ((err: Error) => void) | null = null
	private writeResolve: (() => void) | null = null
	private writeReject: ((err: Error) => void) | null = null

	constructor(options: { logger?: Logger; delayMs?: number }) {
		super()
		this.logger = options.logger ?? new ConsoleLogger()
		this.delayMs = options.delayMs ?? 150 // BLE matches Linux BLE delay
		this.connectionMode_ = ConnectionMode.Bluetooth
		this.productId = ConnectionMode.Bluetooth

		this.setupIpcListeners()
	}

	get connectionMode(): ConnectionMode {
		return this.connectionMode_
	}

	private setupIpcListeners() {
		// Listen for BLE events from the renderer process
		ipcMain.on('ble:ready', () => {
			this.logger.info('[ble-driver] Received ble:ready')
			if (this.connectResolve) {
				this.connectResolve()
				this.connectResolve = null
				this.connectReject = null
			}
		})

		ipcMain.on('ble:failed', (_evt, errStr: string) => {
			this.logger.error('[ble-driver] Received ble:failed:', errStr)
			if (this.connectReject) {
				this.connectReject(new DeviceError(errStr || 'Web Bluetooth connection failed'))
				this.connectResolve = null
				this.connectReject = null
			}
		})

		ipcMain.on('ble:write-done', () => {
			if (this.writeResolve) {
				this.writeResolve()
				this.writeResolve = null
				this.writeReject = null
			}
		})

		ipcMain.on('ble:write-error', (_evt, errStr: string) => {
			this.logger.error('[ble-driver] Received ble:write-error:', errStr)
			if (this.writeReject) {
				this.writeReject(new ControlTransferError(errStr || 'GATT write failed'))
				this.writeResolve = null
				this.writeReject = null
			}
		})

		ipcMain.on('ble:battery', (_evt, pct: number) => {
			this.logger.info('[ble-driver] Received battery update:', pct)
			if (pct !== this.lastBattery) {
				this.lastBattery = pct
				this.emit('batteryChange', pct)
			}
		})

		ipcMain.on('ble:dpi-stage', (_evt, stage: number) => {
			this.logger.info('[ble-driver] Received DPI stage update:', stage)
			this.emit('dpiStageChange', stage)
		})

		ipcMain.on('ble:disconnected', () => {
			this.logger.warn('[ble-driver] Mouse disconnected from GATT')
			this.isOpen = false
			this.emit('error', new DriverError('GATT server disconnected'))
		})
	}

	async open(): Promise<unknown> {
		this.logger.info('[ble-driver] BLE bridge connection assumed open via renderer gesture')
		this.isOpen = true
		return true
	}

	async close(): Promise<void> {
		this.isOpen = false
		this.removeAllListeners()
		const win = getActiveWindow()
		if (win) {
			win.webContents.send('ble:disconnect')
		}
	}

	checkIsOpen(): void {
		// Connection mode is verified via bridge
	}

	async controlTransfer(options: ControlTransferIn): Promise<Buffer>
	async controlTransfer(options: ControlTransferOut): Promise<number>
	async controlTransfer(options: ControlTransferOptions): Promise<number | Buffer> {
		if (Buffer.isBuffer(options.data)) {
			// Write command via GATT fee3
			const arr = Array.from(options.data)
			
			const win = getActiveWindow()
			if (!win) {
				throw new ControlTransferError('Window not available for BLE write')
			}

			await new Promise<void>((resolve, reject) => {
				this.writeResolve = resolve
				this.writeReject = reject
				win.webContents.send('ble:write', arr)
			})

			await delay(this.delayMs)
			return options.data.length
		} else {
			// Read is not directly supported over controlTransfer on BLE (handled via fee4 notifications).
			// We return an empty buffer.
			return Buffer.alloc(options.data)
		}
	}

	getBatteryLevel(timeoutMs = 2000): Promise<number> {
		if (this.lastBattery !== -1) {
			return Promise.resolve(this.lastBattery)
		}

		return new Promise((resolve, reject) => {
			let finished = false

			const cleanup = (): void => {
				if (finished) return
				finished = true
				clearTimeout(timeout)
				this.removeListener('batteryChange', handleBattery)
			}

			const handleBattery = (battery: number): void => {
				if (finished) return
				cleanup()
				resolve(battery)
			}

			const timeout = setTimeout(() => {
				cleanup()
				reject(new TimeoutError('Timeout waiting for BLE battery report'))
			}, timeoutMs)

			this.on('batteryChange', handleBattery)
		})
	}

	onBatteryChange(listener: (battery: number) => void): () => void {
		this.on('batteryChange', listener)
		return () => {
			this.removeListener('batteryChange', listener)
		}
	}

	// Polling rate is USB-only, no-op for BLE
	async setPollingRate(_rate: Rate | PollingRateBuilder): Promise<number> {
		return 0
	}

	// CustomMacro is skipped on BLE
	async setCustomMacro(_options: CustomMacroBuilder | CustomMacroBuilderOptions): Promise<void> {
		return
	}

	async setMacro(config: MacroBuilderOptions | MacrosBuilder): Promise<number> {
		const builder = config instanceof MacrosBuilder ? config : new MacrosBuilder(config)
		const payload = builder.build(ConnectionMode.Adapter)
		
		await this.controlTransfer({
			data: payload,
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})
		return payload.length
	}

	async setUserPreferences(options: UserPreferencesBuilder | UserPreferencesBuilderOptions): Promise<number> {
		const builder = options instanceof UserPreferencesBuilder ? options : new UserPreferencesBuilder(options)
		const payload = builder.build(ConnectionMode.Adapter)

		await this.controlTransfer({
			data: payload,
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})
		return payload.length
	}

	async sendInternalStateResetReportBuilder(): Promise<number> {
		return 0
	}

	async resetPollingRate(): Promise<number> {
		return 0
	}

	async setDpi(options: DpiBuilder | DpiBuilderOptions): Promise<number> {
		const builder = options instanceof DpiBuilder ? options : new DpiBuilder(options)
		const payload = builder.build(ConnectionMode.Adapter)

		await this.controlTransfer({
			data: payload,
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})
		return payload.length
	}

	async resetDpi(): Promise<number> {
		return 0
	}

	async resetMacro(): Promise<number> {
		return 0
	}

	async resetCustomMacro(): Promise<void> {
		return
	}

	async resetUserPreferences(): Promise<number> {
		return 0
	}

	async reset(): Promise<void> {
		return
	}
}

export default AttackSharkX11WinBLE

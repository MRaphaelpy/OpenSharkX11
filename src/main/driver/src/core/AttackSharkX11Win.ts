import { EventEmitter } from 'node:events'
import { ControlTransferError, DeviceError, DriverError, InterfaceError, TimeoutError } from '../errors.js'
import { CustomMacroBuilder, type CustomMacroBuilderOptions, MacroMode } from '../protocols/CustomMacroBuilder.js'
import { DpiBuilder, type DpiBuilderOptions } from '../protocols/DpiBuilder.js'
import { InternalStateResetReportBuilder } from '../protocols/InternalStateResetReportBuilder.js'
import { type MacroBuilderOptions, MacrosBuilder } from '../protocols/MacrosBuilder.js'
import { PollingRateBuilder, type Rate } from '../protocols/PollingRateBuilder.js'
import { UserPreferencesBuilder, type UserPreferencesBuilderOptions } from '../protocols/UserPreferencesBuilder.js'
import {
	Button,
	ConnectionMode,
	type ControlTransferIn,
	type ControlTransferOptions,
	type ControlTransferOut,
	type Logger,
} from '../types.js'
import { bufferStartsWith } from '../utils/bufferUtils.js'
import { delay } from '../utils/delay.js'
import { ConsoleLogger } from '../logger/index.js'

import type { Device as HIDDevice } from 'node-hid'
import HID from 'node-hid'

const VID = 0x1d57
const DEVICE_INTERFACE = 0x02

export interface AttackSharkX11WinEvents {
	batteryChange: [battery: number]
	dpiStageChange: [stage: number]
	error: [error: Error]
}

/**
 * Windows driver for the Attack Shark X11 mouse.
 * Uses node-hid to communicate via HID Feature Reports,
 * which works with the native Windows HID driver (no Zadig needed).
 *
 * Mirrors the public API of AttackSharkX11 (Linux/libusb) so that
 * the Electron main process can use either interchangeably.
 */
export class AttackSharkX11Win extends EventEmitter<AttackSharkX11WinEvents> {
	public readonly productId: number
	private hidDevice: HIDDevice | null = null
	private hidReadDevice: HIDDevice | null = null
	public readonly delayMs: number
	private isOpen: boolean = false
	private lastBattery: number = -1
	private logger: Logger
	private readonly connectionMode_: ConnectionMode
	private readingActive: boolean = false

	constructor(options: { connectionMode: ConnectionMode; logger?: Logger; delayMs?: number }) {
		super()
		if (!options.connectionMode) {
			throw new DriverError('The type of connection was not specified')
		}

		this.logger = options.logger ?? new ConsoleLogger()
		this.delayMs = options.delayMs ?? 250
		this.connectionMode_ = options.connectionMode
		this.productId = options.connectionMode
	}

	get connectionMode(): ConnectionMode {
		return this.connectionMode_
	}

	/**
	 * Opens the HID device on interface 2, collection 4 (usagePage=11).
	 * Windows splits interface 2 into multiple HID collections (Col01–Col04).
	 * Only Col04 (usagePage=11) accepts the vendor-specific Feature Reports
	 * used for DPI, lighting, polling rate, and macros configuration.
	 */
	async open(): Promise<unknown> {
		const allDevices = HID.devices()
		const VENDOR_CONFIG_USAGE_PAGE = 11
		const DATA_REPORT_USAGE_PAGE = 10

		console.log(`[AttackSharkX11Win] Opening. Target VID=0x${VID.toString(16)}, PID=0x${this.productId.toString(16)}, Interface=${DEVICE_INTERFACE}`)
		
		// Find write config device (Col04 - usagePage 11)
		let matchingWrite = allDevices.find(
			(d) =>
				d.vendorId === VID &&
				d.productId === this.productId &&
				d.interface === DEVICE_INTERFACE &&
				d.usagePage === VENDOR_CONFIG_USAGE_PAGE,
		)

		// Fallback for write matching if usagePage isn't populated exactly
		if (!matchingWrite) {
			matchingWrite = allDevices.find(
				(d) =>
					d.vendorId === VID &&
					d.productId === this.productId &&
					d.interface === DEVICE_INTERFACE &&
					(d.path?.includes('Col04') || d.usagePage === undefined)
			)
		}

		// Find read report device (Col03 - usagePage 10)
		let matchingRead = allDevices.find(
			(d) =>
				d.vendorId === VID &&
				d.productId === this.productId &&
				d.interface === DEVICE_INTERFACE &&
				d.usagePage === DATA_REPORT_USAGE_PAGE,
		)

		// Fallback for read matching if usagePage isn't populated exactly
		if (!matchingRead) {
			matchingRead = allDevices.find(
				(d) =>
					d.vendorId === VID &&
					d.productId === this.productId &&
					d.interface === DEVICE_INTERFACE &&
					(d.path?.includes('Col03'))
			)
		}

		if (!matchingWrite || !matchingWrite.path) {
			throw new DeviceError(
				`Device with VID=0x${VID.toString(16)} PID=0x${this.productId.toString(16)} interface=${DEVICE_INTERFACE} config collection not found`,
			)
		}

		try {
			this.hidDevice = new HID.HID(matchingWrite.path)
		} catch (e: unknown) {
			throw new DeviceError(
				`Failed to open configuration HID device at ${matchingWrite.path}`,
				{ cause: e },
			)
		}

		if (matchingRead && matchingRead.path) {
			try {
				this.hidReadDevice = new HID.HID(matchingRead.path)
				this.setupListeners()
			} catch (e: unknown) {
				this.logger.warn(`Failed to open data report HID device at ${matchingRead.path}. Live battery/DPI changes might not work.`, e)
			}
		} else {
			this.logger.warn('Data report HID device (Col03) not found. Live battery/DPI changes might not work.')
		}

		this.isOpen = true
		return true
	}

	private setupListeners(): void {
		if (!this.hidReadDevice) return

		this.hidReadDevice.on('data', (data: Buffer) => {
			// Battery: [03 55 40 01 <level>] (or 03 55 40 03 <level> etc, let's match prefix 03 55 40)
			if (bufferStartsWith(data, Buffer.from([0x03, 0x55, 0x40]))) {
				if (data.length < 5) return
				const battery = data[4]
				if (battery !== undefined && battery !== this.lastBattery) {
					this.lastBattery = battery
					this.emit('batteryChange', battery)
				}
				return
			}

			// DPI stage change: [03 55 10 <stage 1-6> 00]
			if (bufferStartsWith(data, Buffer.from([0x03, 0x55, 0x10]))) {
				if (data.length < 4) return
				const stageOneBased = data[3]
				if (stageOneBased >= 1 && stageOneBased <= 6) {
					this.emit('dpiStageChange', stageOneBased - 1)
				}
				return
			}
		})

		this.hidReadDevice.on('error', (err: Error) => {
			// Filter out expected errors on device disconnect to avoid spamming
			if (err.message.includes('could not read from HID device') || err.message.includes('device not opened')) {
				this.emit('error', err)
			} else {
				this.logger.error('[hid read error]', err)
			}
		})

		this.on('newListener', (event) => {
			if (event === 'batteryChange' && this.listenerCount('batteryChange') === 0) {
				this.startReading()
			}
		})

		this.on('removeListener', (event) => {
			if (event === 'batteryChange' && this.listenerCount('batteryChange') === 0) {
				this.stopReading()
			}
		})
	}

	private startReading(): void {
		if (!this.isOpen || !this.hidReadDevice || this.readingActive) return
		try {
			this.hidReadDevice.resume()
			this.readingActive = true
		} catch (e) {
			this.logger.error('Failed to start reading', e)
		}
	}

	private stopReading(): void {
		if (!this.hidReadDevice || !this.readingActive) return
		try {
			this.hidReadDevice.pause()
			this.readingActive = false
		} catch { /* empty */ }
	}

	async close(): Promise<void> {
		if (!this.isOpen) return

		this.removeAllListeners()
		this.readingActive = false

		if (this.hidReadDevice) {
			try {
				this.hidReadDevice.close()
			} catch { /* empty */ }
			this.hidReadDevice = null
		}

		if (this.hidDevice) {
			try {
				this.hidDevice.close()
			} catch { /* empty */ }
			this.hidDevice = null
		}

		this.isOpen = false
	}

	checkIsOpen(): void {
		if (!this.isOpen) throw new DriverError('You have to open the device first')
	}

	/**
	 * Translates USB control transfers to HID Feature Report operations.
	 *
	 * SET_REPORT (bmRequestType=0x21, bRequest=0x09):
	 *   → sendFeatureReport(buffer)
	 *   The buffer already has the Report ID as byte[0].
	 *
	 * GET_REPORT (bmRequestType=0xA1, bRequest=0x01):
	 *   → getFeatureReport(reportId, length)
	 */
	controlTransfer(options: ControlTransferIn): Promise<Buffer>
	controlTransfer(options: ControlTransferOut): Promise<number>
	async controlTransfer(options: ControlTransferOptions): Promise<number | Buffer> {
		this.checkIsOpen()

		if (!this.hidDevice) {
			throw new ControlTransferError('HID device is not open')
		}

		try {
			if (Buffer.isBuffer(options.data)) {
				// SET_REPORT — write feature report
				// node-hid sendFeatureReport expects the report ID as the first byte,
				// which is already present in the protocol builder buffers.
				const arr = Array.from(options.data)
				this.hidDevice.sendFeatureReport(arr)
				await delay(this.delayMs)
				return options.data.length
			} else {
				// GET_REPORT — read feature report
				const reportId = options.wValue & 0xff
				const buf = this.hidDevice.getFeatureReport(reportId, options.data)
				return Buffer.from(buf)
			}
		} catch (e: unknown) {
			throw new ControlTransferError('HID feature report transfer failed', { cause: e })
		}
	}

	getBatteryLevel(timeoutMs = 1000): Promise<number> {
		this.checkIsOpen()

		return new Promise((resolve, reject) => {
			if (this.connectionMode === ConnectionMode.Wired) {
				return resolve(-1)
			}

			let finished = false

			const cleanup = (): void => {
				if (finished) return
				finished = true
				clearTimeout(timeout)
				this.removeListener('batteryChange', handleBattery)
			}

			const handleBattery = (battery: number): void => {
				if (finished) return
				if (battery <= 100) {
					cleanup()
					resolve(battery)
				}
			}

			const timeout = setTimeout(() => {
				cleanup()
				reject(new TimeoutError('Timeout waiting for battery report'))
			}, timeoutMs)

			this.on('batteryChange', handleBattery)

			if (this.lastBattery !== -1 && this.lastBattery <= 100) {
				cleanup()
				resolve(this.lastBattery)
			}
		})
	}

	onBatteryChange(listener: (battery: number) => void): () => void {
		this.checkIsOpen()
		this.on('batteryChange', listener)
		return () => {
			this.removeListener('batteryChange', listener)
		}
	}

	setPollingRate(rate: Rate | PollingRateBuilder): Promise<number> {
		this.checkIsOpen()
		const builder = rate instanceof PollingRateBuilder ? rate : new PollingRateBuilder().setRate(rate)

		return this.controlTransfer({
			data: builder.build(this.connectionMode),
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})
	}

	async setCustomMacro(options: CustomMacroBuilder | CustomMacroBuilderOptions): Promise<void> {
		this.checkIsOpen()
		const builder = options instanceof CustomMacroBuilder ? options : new CustomMacroBuilder(options)
		const [setMacroBuffer, secondPacket, thirdPacket, fourthPacket] = builder.build(this.connectionMode)

		await this.controlTransfer({
			data: setMacroBuffer,
			bmRequestType: 0x21,
			bRequest: 0x09,
			wValue: 0x0308,
			wIndex: 2,
		})

		await this.controlTransfer({
			data: secondPacket,
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})

		await this.controlTransfer({
			data: thirdPacket,
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})

		await this.controlTransfer({
			data: fourthPacket,
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})
	}

	setMacro(config: MacroBuilderOptions | MacrosBuilder): Promise<number> {
		this.checkIsOpen()
		const builder = config instanceof MacrosBuilder ? config : new MacrosBuilder(config)

		return this.controlTransfer({
			data: builder.build(this.connectionMode),
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})
	}

	setUserPreferences(options: UserPreferencesBuilder | UserPreferencesBuilderOptions): Promise<number> {
		this.checkIsOpen()
		const builder = options instanceof UserPreferencesBuilder ? options : new UserPreferencesBuilder(options)

		return this.controlTransfer({
			data: builder.build(this.connectionMode),
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})
	}

	sendInternalStateResetReportBuilder(): Promise<number> {
		this.checkIsOpen()
		const builder = new InternalStateResetReportBuilder()

		return this.controlTransfer({
			data: builder.build(this.connectionMode),
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})
	}

	resetPollingRate(): Promise<number> {
		this.checkIsOpen()
		const builder = new PollingRateBuilder()

		return this.controlTransfer({
			data: builder.build(this.connectionMode),
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})
	}

	setDpi(options: DpiBuilder | DpiBuilderOptions): Promise<number> {
		this.checkIsOpen()
		const builder = options instanceof DpiBuilder ? options : new DpiBuilder(options)

		return this.controlTransfer({
			data: builder.build(this.connectionMode),
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})
	}

	resetDpi(): Promise<number> {
		this.checkIsOpen()
		const builder = new DpiBuilder()

		return this.controlTransfer({
			data: builder.build(this.connectionMode),
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})
	}

	resetMacro(): Promise<number> {
		this.checkIsOpen()
		const builder = new MacrosBuilder()

		return this.controlTransfer({
			data: builder.build(this.connectionMode),
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})
	}

	async resetCustomMacro(): Promise<void> {
		this.checkIsOpen()
		const builder = new CustomMacroBuilder({
			playOptions: {
				mode: MacroMode.THE_NUMBER_OF_TIME_TO_PLAY,
				times: 1,
			},
			targetButton: Button.BACKWARD,
			macroEvents: [],
		})

		await this.setCustomMacro(builder)
	}

	resetUserPreferences(): Promise<number> {
		this.checkIsOpen()
		const builder = new UserPreferencesBuilder().setKeyResponse(8)

		return this.controlTransfer({
			data: builder.build(this.connectionMode),
			bmRequestType: builder.bmRequestType,
			bRequest: builder.bRequest,
			wValue: builder.wValue,
			wIndex: builder.wIndex,
		})
	}

	async reset(): Promise<void> {
		this.checkIsOpen()
		await this.sendInternalStateResetReportBuilder()
		await this.resetDpi()
		await this.resetUserPreferences()
		await this.resetPollingRate()
		await this.resetMacro()
		await this.resetCustomMacro()
	}
}

export default AttackSharkX11Win

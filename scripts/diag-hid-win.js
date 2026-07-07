// // Test reading from all collections on interface 2
// const HID = require('node-hid')

// const VID = 0x1d57
// const all = HID.devices().filter(d => d.vendorId === VID && d.interface === 2)

// console.log(`Found ${all.length} HID collections on interface 2:\n`)

// for (const d of all) {
//   const label = d.path.match(/Col\d+/)?.[0] || d.path.slice(-30)
//   console.log(`\n=== Testing Read on ${label} (usagePage=${d.usagePage}, usage=${d.usage}) ===`)
  
//   let dev
//   try {
//     dev = new HID.HID(d.path)
//     console.log('  Successfully opened')
//   } catch (e) {
//     console.log(`  OPEN FAILED: ${e.message}`)
//     continue
//   }

//   // Set up data and error listeners
//   dev.on('data', (data) => {
//     console.log(`  [${label}] DATA:`, Buffer.from(data).toString('hex'))
//   })

//   dev.on('error', (err) => {
//     console.log(`  [${label}] ERROR:`, err.message)
//   })

//   // Try to write a trigger command to get a report (e.g. battery trigger if any, or just wait a bit)
//   try {
//     // Let it run for 1 second to see if it immediately errors or stays open
//     console.log('  Waiting 1 second to see if read error occurs...')
//   } catch (e) {
//     console.log('  Trigger failed:', e.message)
//   }

//   // Keep it open for 1.5 seconds
//   setTimeout(() => {
//     try {
//       dev.close()
//       console.log(`  Closed ${label} without issues.`)
//     } catch (e) {
//       console.log(`  Error closing:`, e.message)
//     }
//   }, 1500)
// }

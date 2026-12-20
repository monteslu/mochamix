import { readFile,writeFile } from 'node:fs/promises'
const root=new URL('../apps/desktop/resources/controllers/',import.meta.url)
const rows=JSON.parse(await readFile(new URL('index.json',root),'utf8'))
const lines=['# MochaMix controller checks','','Run `node scripts/controller-report.mjs` to refresh this inventory. The bundled mappings supply the evidence in this table. The binding counts describe XML declarations. Scripts may implement additional controls.','','## Before a show','','1. Open Studio → Easy → Detect controllers and audio. Pick the mapping in Preferences if automatic matching cannot identify it.','2. Set master to the venue pair and headphones to a separate pair. Check actual jack routing with the PA muted. Test PFL and then the master independently.','3. Test both decks, transport, jog touch and release, hotcues, feedback LEDs and displays. Unplug and reconnect while the other deck plays.','4. Record the OS, firmware revision, output pairs and results for each control before marking a profile verified. No device below has passed a physical test in this run.','','| Mapping | Transport | XML controls | XML outputs | Jog / wheel references | Scripts | OS, firmware, audio routing, LEDs, display and reconnect |','|---|---|---:|---:|---|---:|---|']
for(const row of rows){
 const xml=await readFile(new URL(row.file,root),'utf8')
 const name=row.name.replaceAll('|','\\|')
 const count=pattern=>(xml.match(pattern)||[]).length
 lines.push('| '+name+' | '+(row.file.includes('.hid.')?'HID':'MIDI')+' | '+count(/<control[\s>]/gi)+' | '+count(/<output[\s>]/gi)+' | '+(/jog|wheel|scratch/i.test(xml)?'Present':'Unknown')+' | '+count(/<file\s/gi)+' | Untested |')
}
await writeFile(new URL('../docs/controllers.md',import.meta.url),lines.join('\n')+'\n')

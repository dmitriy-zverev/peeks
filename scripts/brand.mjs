import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = 'assets/brand'
const temp = mkdtempSync(join(tmpdir(), 'snapcode-'))
const half = 'M42 5H86Q95 5 89 12L75 28Q72 32 66 32H45C36 32 34 41 41 45L46 48V59Q46 63 42 61L14 47C5 42 5 33 12 26L33 8Q36 5 42 5Z'
const mark = (color,scale=1) => `<g transform="translate(50 50) scale(${scale}) translate(-50 -50)" fill="${color}"><path d="${half}"/><path transform="rotate(180 50 50)" d="${half}"/></g>`
const svg = (body,width=100) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 100" width="${width*10}" height="1000">${body}</svg>\n`
const save = (name,data) => writeFileSync(join(dir,name+'.svg'),data)
const render = (data,out,...sizes) => {
  const input = join(temp,'source.svg')
  writeFileSync(input,data)
  execFileSync('node_modules/.bin/tauri',['icon',input,'-o',out,...sizes.flatMap(n=>['-p',String(n)])],{stdio:'pipe'})
}
const png = (data,path,size) => {
  render(data,temp,size)
  copyFileSync(join(temp,size+'x'+size+'.png'),path)
}
// Custom lowercase lettering, outlined so the logo does not require fonts.
const bowl = 'M0 50a18 18 0 1 0 36 0a18 18 0 1 0 -36 0'
const c = 'M33 40A18 18 0 1 0 33 60'
const letters = [
  [0,'M30 37C23 28 3 31 3 41C3 52 30 47 30 58C30 70 9 71 1 62'],
  [45,'M0 71V30M0 49C0 27 31 25 31 47V71'],
  [90,bowl+'M36 30V71'],[141,bowl+'M0 30V87'],
  [190,c],[234,bowl],[282,bowl+'M36 13V71'],
  [332,'M33 60A18 18 0 1 1 36 49H1']
]
for (const [suffix,color] of [['','#101012'],['-white','#fff']]) {
  save('mark'+suffix,svg(mark(color)))
  save('logo'+suffix,svg(mark(color,.89)+`<g transform="translate(112 0)" fill="none" stroke="${color}" stroke-width="10">${letters.map(([x,d])=>`<path transform="translate(${x} 0)" d="${d}"/>`).join('')}</g>`,490))
}
const variants = {
  'matte-black':['49494b 242426 151517','fff','666669 121214 343436'],
  'liquid-glass':['989fa9 414653 181c25 404856 87909f','fff','fff 888e99 fff'],
  obsidian:['232326 080809 000','fff 97979b eeeef0 85858a fff','48484b 030303 272729'],
  'pure-minimal':['000','fff','000'],
  silver:['fafafa c2c4c6 eeeff0 a2a4a8','161719','fff 88898b ddd'],
  inverted:['fff f4f4f4 e7e7e8','262628','fff ccc ddd']
}
function gradient(id,palette) {
  const colors = palette.split(' ')
  return `<linearGradient id="${id}" x2="20%" y2="100%">${colors.map((color,i)=>`<stop offset="${i/Math.max(1,colors.length-1)}" stop-color="#${color}"/>`).join('')}</linearGradient>`
}
const shape = 'M50 10C67 10 76 10 83 17S90 33 90 50 90 76 83 83 67 90 50 90 24 90 17 83 10 67 10 50 10 24 17 17 33 10 50 10Z'
try {
  for (const [name,[bg,fg,rim]] of Object.entries(variants)) {
    const glass = name==='liquid-glass' ? '<path fill="white" opacity=".19" d="M12 49Q11 25 19 19T50 12Q79 11 84 25Q59 48 12 49Z"/>' : ''
    const art = svg(`<defs>${gradient('bg',bg)}${gradient('fg',fg)}${gradient('rim',rim)}</defs><path d="${shape}" fill="url(#bg)" stroke="url(#rim)" stroke-width=".8"/>${glass}${mark('url(#fg)',.59)}`)
    save(name,art)
    const out = join(temp,name)
    render(art,out)
    png(art,dir+'/'+name+'.png',1024)
    copyFileSync(out+'/icon.icns',dir+'/'+name+'.icns')
    if(name==='matte-black'){
      copyFileSync(dir+'/'+name+'.png','app-icon.png')
      for(const file of readdirSync(out)) if(/\.(png|ico|icns)$/.test(file)) copyFileSync(join(out,file),'src-tauri/icons/'+file)
      png(art,'public/favicon.png',64)
    }
  }
  png(svg(mark('black',.8)),'src-tauri/icons/tray-idle.png',44)
  const workingSource = readFileSync(join(dir,'tray/tray-working.svg'),'utf8')
  for(const state of ['working','done','notification']) {
    png(readFileSync(join(dir,'tray','tray-'+state+'.svg'),'utf8'),'src-tauri/icons/tray-'+state+'.png',44)
  }
  // 24 frames, one full rotation: smooth menu bar spinner for the working state.
  const frames = 24
  for(let i=0;i<frames;i++) {
    const deg = (360*i/frames).toFixed(1).replace(/\.0$/,'')
    const art = workingSource.replace('translate(16.5 16)',`translate(16.5 16) rotate(${deg})`)
    png(art,`src-tauri/icons/tray-working-${String(i).padStart(2,'0')}.png`,44)
  }
} finally {
  rmSync(temp,{recursive:true,force:true})
}

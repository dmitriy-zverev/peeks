import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = 'assets/brand'
const temp = mkdtempSync(join(tmpdir(), 'peeks-'))
// B1: offset eyes, rounded head and two three-lobed paws.
const head = 'M6 62V50Q6 24 33 24H67Q94 24 94 50V62C85 60 78 65 77 73H23C22 65 15 60 6 62Z'
const eyes = 'M19 46a7 11 0 1 0 14 0a7 11 0 1 0 -14 0M37 46a7 11 0 1 0 14 0a7 11 0 1 0 -14 0'
const paw = 'M0 75C0 61 21 61 21 75C21 80 15 81 14 76C14 81 7 81 7 76C6 81 0 80 0 75Z'
const mark = (color,scale=1) => `<g transform="translate(50 50) scale(${scale}) translate(-50 -52)" fill="${color}"><path fill-rule="evenodd" d="${head}${eyes}"/><path d="${paw}"/><path transform="translate(79 0)" d="${paw}"/></g>`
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
// Custom Peeks lettering with no external font dependency.
const e = 'M33 62C22 74 0 67 0 50A18 18 0 1 1 36 50H1'
const letters = [
  [0,'M0 68V17H18C39 17 39 48 18 48H0'],
  [45,e],[96,e],[149,'M0 15V68M30 32L1 54M14 45L33 68'],
  [195,'M29 36C22 29 2 31 2 41C2 52 30 47 30 58C30 70 9 71 1 63']
]
const logo = (color) => svg(mark(color,.98)+`<g transform="translate(124 7)" fill="none" stroke="${color}" stroke-width="11" stroke-linecap="round" stroke-linejoin="round">${letters.map(([x,d])=>`<path transform="translate(${x} 0)" d="${d}"/>`).join('')}</g>`,360)
for (const [suffix,color] of [['','#101012'],['-white','#fff']]) {
  save('mark'+suffix,svg(mark(color)))
  save('logo'+suffix,logo(color))
}

const badges = {
  idle:'',
  working:'<path d="M1.65 -3.2 A3.6 3.6 0 1 1 -1.65 -3.2" fill="none" stroke="black" stroke-width="1.6" stroke-linecap="round"/>',
  done:'<path fill-rule="evenodd" d="M0 -4.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0 -9 M-2.95 0L-1.85 -1.1L-.65 .1L1.9 -2.45L3 -1.35L-.65 2.3Z"/>',
  notification:'<path fill-rule="evenodd" d="M0 -4.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0 -9 M-.9 -2.9H.9L.7 .6H-.7Z M0 1.4a.85 .85 0 1 0 0 1.7a.85 .85 0 1 0 0 -1.7"/>'
}
function tray(state,angle=0) {
  const y = state==='notification'? 6 : 16
  return `<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 22 22">
  <defs><clipPath id="cut"><path clip-rule="evenodd" d="M0 0H22V22H0Z M16.5 ${y-5.5}a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0 -11"/></clipPath></defs>
  <g ${state==='idle'?'':'clip-path="url(#cut)"'}><g transform="translate(1 1) scale(.2)">${mark('black')}</g></g>
  <g transform="translate(16.5 ${y}) rotate(${angle})">${badges[state]}</g>
</svg>\n`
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
    const art = svg(`<defs>${gradient('bg',bg)}${gradient('fg',fg)}${gradient('rim',rim)}</defs><path d="${shape}" fill="url(#bg)" stroke="url(#rim)" stroke-width=".8"/>${glass}${mark('url(#fg)',.64)}`)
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
  for (const state of Object.keys(badges)) {
    const name = 'tray-'+state
    const art = tray(state)
    save('tray/'+name,art)
    png(art,dir+'/tray/'+name+'-22.png',22)
    png(art,dir+'/tray/'+name+'.png',44)
    copyFileSync(dir+'/tray/'+name+'.png','src-tauri/icons/'+name+'.png')
  }
  for(let i=0;i<24;i++) {
    png(tray('working',15*i),`src-tauri/icons/tray-working-${String(i).padStart(2,'0')}.png`,44)
  }
  const tiles = Object.keys(variants).map((name,i) =>
    `<image x="${i%3*300}" y="${Math.floor(i/3)*300}" width="300" height="300" href="data:image/png;base64,${readFileSync(join(dir,name+'.png')).toString('base64')}"/>`)
  const lockup = logo('#101012').replace('width="3600" height="1000"','x="126" y="630" width="648" height="180"')
  png(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"><rect width="900" height="900" fill="#eee"/>${tiles.join('')}${lockup}</svg>`,dir+'/preview.png',900)
} finally {
  rmSync(temp,{recursive:true,force:true})
}

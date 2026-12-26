import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
const file=join(process.argv[2],'src/burn/drv/dataeast/d_dec8.cpp')
let s=readFileSync(file,'utf8')
if (s.includes('static void csilver_hle_write(')) {
  if (!s.includes('i8751_value == 0x054c')) throw Error('已有补丁版本不匹配，请使用干净源码')
  process.exit(0)
}
function change(a,b) {
  const i=s.indexOf(a)
  if(i<0 || s.indexOf(a,i+a.length)>=0) throw Error('补丁位置不唯一：'+a.slice(0,60))
  s=s.slice(0,i)+b+s.slice(i+a.length)
}
change('static void csilver_main_write(UINT16 address, UINT8 data)', `// 无 MCU 的旧包使用命令级模拟，保留实际 MCU 存在时的原有路径。
static INT32 csilver_hle_coin = 0, csilver_hle_latch = 0, csilver_hle_sound = 0;
static void csilver_hle_write(INT32 offset, INT32 data)
{
  i8751_return = 0;
  if (offset == 0) {
    i8751_value = (i8751_value & 0xff) | (data << 8);
    M6809SetIRQLine(0, M6809_FIRQ_LINE, CPU_IRQSTATUS_HOLD);
  } else {
    i8751_value = (i8751_value & 0xff00) | data;
  }
  if ((DrvInputs[4] & 0x60) == 0x60) csilver_hle_latch = 1;
  else if (csilver_hle_latch) {
    csilver_hle_coin++;
    csilver_hle_latch = 0;
    csilver_hle_sound = 0x1200;
    i8751_return = 0x1200;
    return;
  }
  if (i8751_value == 0x054a || i8751_value == 0x054c) {
    i8751_return = 0xff00 | ((~i8751_value) & 0xff);
    csilver_hle_coin = csilver_hle_sound = 0;
  }
  if ((i8751_value >> 8) == 0x01) i8751_return = 0;
  if ((i8751_value >> 8) == 0x02) {
    i8751_return = csilver_hle_sound | csilver_hle_coin;
    csilver_hle_sound = 0;
  }
  if (i8751_value == 3 && csilver_hle_coin) csilver_hle_coin--;
}

static void csilver_main_write(UINT16 address, UINT8 data)`)
const start=s.indexOf('static void csilver_main_write('), end=s.indexOf('static UINT8 csilver_main_read(',start)
let part=s.slice(start,end)
if(!part.includes('i8751_write(address & 1, data);')) throw Error('缺少 MCU 写入')
part=part.replace('i8751_write(address & 1, data);','if (realMCU) i8751_write(address & 1, data);\n                else csilver_hle_write(address & 1, data);')
s=s.slice(0,start)+part+s.slice(end)
change('if (BurnLoadRom(DrvMCURom    + 0x00000,  15, 1)) return 1;', '(void)BurnLoadRom(DrvMCURom + 0x00000, 15, 1);')
change('{ "dx-8.19a",\t\t0x01000, 0xc0266263, 7 }','{ "dx-8.19a",\t\t0x01000, 0xc0266263, 7 | BRF_OPT }')
change('static INT32 CsilverDoReset()\n{','static INT32 CsilverDoReset()\n{\n  csilver_hle_coin = csilver_hle_latch = csilver_hle_sound = 0;')
const scan=s.indexOf('static INT32 CsilverScan('), next=s.indexOf('// Captain Silver (World)',scan)
part=s.slice(scan,next)
part=part.replace('SCAN_VAR(RomBank);','SCAN_VAR(RomBank);\n    SCAN_VAR(csilver_hle_coin);\n    SCAN_VAR(csilver_hle_latch);\n    SCAN_VAR(csilver_hle_sound);')
s=s.slice(0,scan)+part+s.slice(next)
writeFileSync(file,s)

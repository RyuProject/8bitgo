/**
 * 大陆访客 IP → 运营商（电信 ct / 联通 cu / 移动 cm），只给优选线路回报分组用。
 *
 * 为什么要分：deploy/cname-optimizer 已经按电信 / 联通 / 移动各管一条 CNAME 线路，源站体检也按三网分开测，
 * 但玩家回报以前不分运营商，三条线路看到的是同一份数据 —— 移动玩家全连不上，也会把电信线路一起判坏。
 *
 * 用 @ip-location-db/iptoasn-asn-mmdb（PDDL-1.0，iptoasn.com 的 BGP 数据，离线，不打第三方接口），约 9.5MB。
 * 先查已知的骨干 / 省网 ASN，查不到再按 AS 组织名兜底；都认不出就是 null（按「不分运营商」统计）。
 * 只产出 ct / cu / cm 三个标签，不存 ASN、不存 IP；库没装好就全部返回 null，不能拖垮上报接口。
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

/** 三大运营商常见的骨干网与省网 ASN（各省 CMNET-xx-AP、China169 省网等） */
const ASN_ISP = new Map()
const add = (isp, list) => { for (const asn of list) ASN_ISP.set(asn, isp) }
// 只放确认过的骨干 / 省网号段；其余各省小号靠下面的组织名兜底，宁可认不出也不要标错
add('ct', [4134, 4809, 4811, 4812, 4813, 4816, 23724, 58466, 134774, 136188])
add('cu', [4808, 4814, 4837, 9929, 10099, 17621, 17622, 17623, 17816, 136958, 135061])
add('cm', [9808, 24400, 56040, 56041, 56042, 56043, 56044, 56045, 56046, 56047, 56048, 58453, 132525, 134810])

const ORG_RULES = [
  ['cm', /CMNET|CHINA\s*MOBILE|CMCC/i],
  ['cu', /CHINA169|CNCGROUP|CHINA\s*UNICOM|UNICOM|CHINANETCOM/i],
  ['ct', /CHINANET|CHINA\s*TELECOM|CHINATELECOM|CN2/i],
]

/** 纯函数：mmdb 记录 → 运营商标签 */
export function ispFromAsnRecord(record) {
  const asn = Number(record?.autonomous_system_number)
  if (Number.isSafeInteger(asn) && ASN_ISP.has(asn)) return ASN_ISP.get(asn)
  const org = String(record?.autonomous_system_organization || '')
  for (const [isp, re] of ORG_RULES) if (re.test(org)) return isp
  return null
}

let reader = null
let loaded = false

function asnReader() {
  if (loaded) return reader
  loaded = true
  try {
    const require_ = createRequire(import.meta.url)
    const { Reader } = require_('mmdb-lib')
    reader = new Reader(readFileSync(require_.resolve('@ip-location-db/iptoasn-asn-mmdb/iptoasn-asn.mmdb')))
  } catch (e) {
    console.warn('[route-isp] ASN 库没加载上，线路回报不分运营商：', e?.message || e)
  }
  return reader
}

/** IP → 'ct' | 'cu' | 'cm' | null。第一次调用时才加载库（只有大陆访客的线路上报会用到）。 */
export function ispOfIp(ip) {
  const r = asnReader()
  if (!r || typeof ip !== 'string' || !ip) return null
  try {
    return ispFromAsnRecord(r.get(ip.replace(/^::ffff:/, '')))
  } catch {
    return null
  }
}

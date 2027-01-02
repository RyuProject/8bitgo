/**
 * PSP 开局读盘顺序（热点清单）。由 `node scripts/record-psp-hot-blocks.mjs` 录制生成，别手改。
 *
 * 键是镜像的 romv：换了 ROM 键就对不上，清单自动失效，只是退回没有提前取。
 * 值是 [核心开机前要读的块数, 按先后排的 2 MiB 盘块序号, 用不用系统字体]。
 */
export interface PspHotBlocks {
  blockBytes: number
  boot: number
  blocks: number[]
  /** 这款游戏开局会用系统字体：字体包跟着核心一起下，不排到后面 */
  fonts: boolean
}

const HOT: Record<string, [boot: number, blocks: number[], fonts?: 'fonts']> = {
  // BEGIN RECORDED
  '5283b3a718847ec72d7f358e3883328c-164': [5, [0, 652, 653, 15, 16, 14, 31, 94, 29, 92, 180, 30, 28, 33, 99, 166, 55, 56, 57, 147, 37, 95, 24, 112, 540, 603, 604, 567, 82, 548, 89, 78, 25, 87, 110, 399, 85, 100, 149, 71, 395, 531, 134, 396, 157, 487, 156, 376]], // kono-aozora-ni-yakusoku-o.zh-Hans.chd
  '69d09347f2a4ba857ebfd6de1bfc9c10-115': [3, [0, 456, 1, 2, 298, 439, 440, 245, 328, 299, 232, 223, 348, 222], 'fonts'], // gran-turismo.zh-Hans.chd
  'b39bea2e4fc834d9c7065fb54964c8b4-88': [6, [0, 349, 13, 1, 2, 144, 14, 164, 50, 51, 78, 40, 21, 37, 127, 109, 231, 193, 336, 328, 232, 330, 331, 332], 'fonts'], // silent-hill-origins.en.chd
  '72f26d298dd9babb5a3e9c44be4d38f6-19': [4, [0, 74, 12, 1, 13, 14]], // patapon.ja.chd
  'd2e840999a1659fc382a54c2d30e9a3d-18': [4, [0, 71, 12, 1, 13, 14]], // patapon.en.chd
  '04ce5b40ca09618de09f9790461c7732-87': [3, [0, 346, 2, 1, 301, 96, 3, 269]], // 9676b819a3439478145c7494f5b9e9f8fa843bdfe530e479568f66354e29b840.zh-Hans.chd
  '87bdf24e5744bb4a8cd06fb4f7ef1d9a-182': [4, [0, 726, 727, 13, 14, 23, 144, 135, 653], 'fonts'], // djmax-portable-clazziquai-edition.en.chd
  'b435e9754bab841817204cf153fa532b-86': [7, [0, 342, 343, 1, 2, 3, 4, 168, 37, 167, 15, 74, 101, 38, 64, 63, 45, 73, 60, 151, 132, 341, 187, 174, 278, 181, 190, 171, 172]], // 0540a4f3b9d749df7fe4b446067e2c4f14bd4b987da235f912012a7b26765918.zh-Hans.chd
  'f3b69a45a1fba965cc24bc73d02f78d8-124': [5, [0, 494, 495, 3, 17, 2, 142, 446, 391, 18, 447, 445, 175, 11]], // air.zh-Hans.chd
  'd9ea2e23e2aeb6eb1254292a5c33bbef-120': [4, [0, 478, 479, 10, 477, 131, 430, 429, 376, 428, 165], 'fonts'], // air.en.chd
  '50994ceed9837e4f7a02ed162b57cf7e-34': [4, [0, 134, 14, 15, 133, 3, 132, 125, 126, 19, 20]], // clannad-hikari-mimamoru-sakamichi-de-joukan.zh-Hans.chd
  '1a9e9be4b86deaf468fcecdc2ab0307f-38': [3, [0, 150, 9, 10, 37, 38, 107, 11, 106, 55, 25, 26, 108]], // boku-no-natsuyasumi-portable-mushi-mushi-hakase-to-teppen-yama-no-himitsu.ja.chd
  'e140925d6414163303ff2c2666b8487c-111': [4, [0, 442, 443, 1, 394, 25, 42, 43, 435, 439, 440, 441, 2, 3, 397, 422, 423, 44, 4, 11, 398]], // 36c2e7e26b767b5f3cb85fd83942748faf623a451aaad4ca201223ec0adb1f8d.zh-Hans.chd
  'a1feec7343fafd60d02dc864f06544fa-34': [4, [0, 133, 134, 14, 132, 131, 124, 125, 18, 19], 'fonts'], // clannad-hikari-mimamoru-sakamichi-de-joukan.ja.chd
  'e4408ea0859ca4a39f919c677a74b9cf-38': [2, [0, 149, 9, 37, 38, 105, 10, 55, 25, 26, 107]], // boku-no-natsuyasumi-portable-mushi-mushi-hakase-to-teppen-yama-no-himitsu.zh-Hans.chd
  '395d77fc8150a15c0b31932e557d7e2a-48': [4, [0, 15, 1, 2, 16]], // patapon-2-don-chaka.zh-Hans.cso
  'ea0864debcd0cc78be16a0608d20963f-38': [4, [0, 151, 14, 1, 15, 16]], // patapon-2-don-chaka.en.chd
  'd2dd8ed4350e6df0a8c25769e8872554-168': [5, [0, 666, 667, 668, 14, 370, 630, 631, 632, 633, 634, 512, 517, 515, 352]], // dj-max-portable-hot-tunes.en.chd
  // END RECORDED
}

export function pspHotBlocksFor(url: string): PspHotBlocks | undefined {
  const romv = /[?&]romv=([^&#]+)/.exec(url)?.[1]
  const entry = romv ? HOT[decodeURIComponent(romv)] : undefined
  return entry && { blockBytes: 2 * 1024 * 1024, boot: entry[0], blocks: entry[1], fonts: entry[2] === 'fonts' }
}

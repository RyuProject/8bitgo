/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_EJS_PATH?: string
  readonly VITE_RUFFLE_PATH?: string
  readonly VITE_J2ME_PATH?: string
  readonly VITE_PLAY_PATH?: string
  readonly VITE_PPSSPP_PATH?: string
  readonly VITE_DOLPHIN_PATH?: string
  readonly VITE_CLOUDGAME_URL?: string
  readonly VITE_CLOUDGAME_ZONE?: string
  readonly VITE_API_URL?: string
  readonly VITE_NETPLAY_URL?: string
  readonly VITE_NETPLAY_ICE?: string
  readonly VITE_CLOUDGAME_URL?: string
  readonly VITE_CLOUDGAME_ZONE?: string
  readonly VITE_API_URL?: string
  readonly VITE_NETPLAY_URL?: string
  readonly VITE_CLOUDGAME_URL?: string
  readonly VITE_CLOUDGAME_ZONE?: string
  readonly VITE_API_URL?: string
  readonly VITE_SITE_NAME?: string
  readonly VITE_CONTACT_EMAIL?: string
  readonly VITE_SITE_URL?: string
  /** 官方 X / Twitter 账号（@开头）。没有就留空，twitter:site 会整条不输出 */
  readonly VITE_TWITTER_SITE?: string
  readonly VITE_CLARITY_PROJECT_ID?: string
  readonly VITE_ROM_BASE_URL?: string
  /** ROM 加速镜像（EdgeOne），大文件开局前与主域测速择优（见 services/roms.ts romMirrorUrl） */
  readonly VITE_ROM_MIRROR_URL?: string
  /** 下载优选域；与 ROM 主域指向同一 Worker / R2 对象，仅在失败或测速更快时选用。 */
  readonly VITE_ROM_DOWNLOAD_URL?: string
  readonly VITE_COVER_URL?: string
  /** 页面开在 cn.8bitgo.com 时改用的封面域（EdgeOne，见 shared/cn-host.js） */
  readonly VITE_CN_COVER_URL?: string
  /** `1` 时卡片封面走 Cloudflare Image Transformations（见 services/roms.ts coverSrcSet） */
  readonly VITE_COVER_TRANSFORM?: string
  /** 图片变换额度重置前暂停生成变换 URL；时间为 ISO 8601。 */
  readonly VITE_COVER_TRANSFORM_RESUME_AT?: string
  readonly VITE_ROM_API_URL?: string
  readonly VITE_ROM_PREFIX?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

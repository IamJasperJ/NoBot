import { api } from '../api/client'
import { applyLanguage, getLanguage } from './index'

/** 登录后先应用本机缓存，再同步其他设备保存的语言设置。 */
export async function initLanguage() {
  applyLanguage(getLanguage())
  try {
    const { language } = await api.getAppSettings()
    if (language && language !== getLanguage()) applyLanguage(language)
  } catch {
    // 无法读取设置时继续使用缓存。
  }
}

import React, { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ExternalLink, FileUp, FolderOpen, FolderSearch, Loader2, X } from 'lucide-react'
import { SlotOutlet } from '../../plugin-host/views'
import { getPluginDirectories } from '../../utils/pluginApi'

const MARKET_REPO_URL = 'https://github.com/LuckyLilliaDev/LuckyLillia.Market'

export interface LocalInstalledPlugin {
  name: string
  title?: string
  version?: string
  updated?: boolean
  entries?: string[]
}

interface Props {
  scanning: boolean
  busy: boolean
  onScan(): Promise<void>
  onClose(): void
  onInstalled(installed?: LocalInstalledPlugin): void
}

const LocalInstallDialog: React.FC<Props> = ({ scanning, busy, onScan, onClose, onInstalled }) => {
  const [directories, setDirectories] = useState<string[] | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const ref = useRef<HTMLDialogElement>(null)
  const title = useId()
  useEffect(() => {
    const dialog = ref.current!
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialog.showModal()
    return () => { dialog.close(); previous?.focus() }
  }, [])
  useEffect(() => {
    let active = true
    setDirectories(null)
    setError('')
    getPluginDirectories().then(({ roots }) => { if (active) setDirectories(roots) })
      .catch(e => { if (active) setError(e instanceof Error ? e.message : String(e)) })
    return () => { active = false }
  }, [retry])
  return createPortal(
    <dialog ref={ref} aria-labelledby={title} onCancel={event => { event.preventDefault(); onClose() }}
      className="r-window m-auto max-w-lg overflow-y-auto border-0 bg-transparent p-0 text-theme backdrop:bg-black/40"
      style={{ width: 'calc(100% - 2rem)', maxHeight: 'calc(100dvh - 2rem)' }}>
      <div className="glass glass-thick r-window">
        <div className="p-4 sm:p-6 flex items-center gap-3 hairline-b">
          <FileUp size={22} className="text-pink-500 shrink-0" />
          <h3 id={title} className="text-lg font-semibold flex-1 min-w-0">本地安装</h3>
          <button type="button" onClick={onClose} title="关闭" aria-label="关闭本地安装" className="p-2 -mr-2 shrink-0 rounded-lg text-theme-muted hover:bg-theme-item hover:text-theme"><X size={20} /></button>
        </div>
        <div className="p-4 sm:p-6 space-y-5">
          <div className="rounded-xl bg-theme-item p-3 sm:p-4 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h4 className="flex items-center gap-2 text-sm font-medium min-w-0"><FolderOpen size={17} className="text-theme-muted shrink-0" />插件目录</h4>
              <button type="button" disabled={scanning || busy} onClick={() => void onScan()} title="扫描插件目录"
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs sm:text-sm text-theme-secondary hover:text-theme hover:bg-theme-item-hover whitespace-nowrap disabled:opacity-40">
                {scanning ? <Loader2 size={15} className="animate-spin" /> : <FolderSearch size={15} />}
                {scanning ? '正在扫描…' : '扫描'}
              </button>
            </div>
            {error ? <div role="alert" className="flex items-start gap-2 text-xs">
              <p className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-red-500">读取插件目录失败：{error}</p>
              <button type="button" onClick={() => setRetry(value => value + 1)} className="shrink-0 whitespace-nowrap text-pink-500 hover:underline">重试</button>
            </div> : directories === null ? <p className="text-xs text-theme-muted">正在读取插件目录…</p> : directories.length ? (
              <div className="space-y-2">
                {directories.map((directory, index) => <div key={directory + index}>
                  {index > 0 && <p className="mb-1 text-xs text-theme-muted">其他扫描目录</p>}
                  <code className="block text-xs sm:text-sm leading-relaxed break-all select-all">{directory}</code>
                </div>)}
              </div>
            ) : <p className="text-xs text-theme-muted">尚未配置插件目录</p>}
            <p className="text-xs text-theme-muted leading-relaxed">也可以将解压后的插件放入目录，再点击扫描。每个插件放在独立文件夹内，扫描到的新插件会提示确认启用。</p>
          </div>
          <SlotOutlet name="plugins.install" props={{ onInstalled, disabled: scanning }}>
            <p className="text-sm text-theme-secondary">启用「插件市场」后可上传插件包。</p>
          </SlotOutlet>
        </div>
        <div className="px-4 sm:px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3 hairline-t">
          <p className="text-xs text-theme-muted flex-1 min-w-0">开发了自己的插件？可提交收录到插件市场。</p>
          <a
            href={MARKET_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="btn-glass inline-flex self-end sm:self-auto shrink-0 items-center gap-1.5 text-xs sm:text-sm whitespace-nowrap"
          >
            发布插件
            <ExternalLink size={14} />
          </a>
        </div>
      </div>
    </dialog>, document.body,
  )
}

export default LocalInstallDialog

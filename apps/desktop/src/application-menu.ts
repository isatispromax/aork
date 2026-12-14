import { Menu } from 'electron';

export function installApplicationMenu(configure: () => void): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'Aork',
      submenu: [
        { role: 'about', label: '关于 Aork' },
        { label: '工作台配置…', accelerator: 'CommandOrControl+Shift+H', click: configure },
        { type: 'separator' },
        { role: 'quit', label: '退出 Aork' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'close', label: '关闭窗口' },
        { role: 'minimize', label: '最小化' },
        { role: 'togglefullscreen', label: '切换全屏' },
        { type: 'separator' },
        { role: 'zoomIn', label: '放大页面' },
        { role: 'zoomOut', label: '缩小页面' },
        { role: 'resetZoom', label: '重置页面缩放' },
      ],
    },
  ]));
}

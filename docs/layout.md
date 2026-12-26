# 页面布局约定

常规页面的顶栏、正文和页脚使用同一套外框尺寸。尺寸集中定义在
`src/index.css` 的 `.site-shell` 中。默认左右留白为 1rem，内容最大宽度为 1600px。
首页通过 `.site-shell--wide` 使用全部可用宽度，左右留白保持一致。

- 顶栏和页脚使用 `layout-frame`，正文使用 `container-x`。
- 横向滚动轨道使用 `container-bleed`，首尾卡片和正文共用边线。组件内的轨道可通过 `HScroll` 的 `bleed={false}` 保持局部留白。
- 侧栏和消息抽屉在应用壳中为内容预留空间。页面宽度判断优先使用 `page-content` 容器查询。
- 新页面避免单独设置外框的横向 padding、负外边距或最大宽度。播放器、电视等独立页面按自身需求布局。
- 平板顶栏保留菜单和标志，搜索框排在它们之后。桌面搜索框和移动端展开的搜索框与正文左边线对齐。

运行 `npm run test:responsive-layout` 检查规则。该检查已加入构建前流程。
运行 `npm run test:layout-browser` 检查真实浏览器中的对齐、横向溢出和轨道首尾。
浏览器测试需要 Chrome，非默认安装位置可通过 `CHROME_PATH` 指定。

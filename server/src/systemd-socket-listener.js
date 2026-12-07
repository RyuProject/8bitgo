/**
 * 在生产 systemd socket activation 下接管 systemd 保留的监听 fd；本地开发仍按 PORT 直接监听。
 *
 * systemd 在 Node 重启时继续持有 8788 的监听 socket，新 TCP 连接会先留在内核队列，
 * 等新进程启动后再由它 accept，避免 nginx 在进程切换的几秒内收到 connection refused。
 */
export function listenWithSystemdSocket(server, { port, onListening }) {
  const listenFds = process.env.LISTEN_FDS
  const listenPid = process.env.LISTEN_PID
  const required = /^(?:1|true|yes|on)$/i.test(process.env.BITGO_REQUIRE_SYSTEMD_SOCKET ?? '')
  const hasActivationEnv = listenFds !== undefined || listenPid !== undefined

  if (!hasActivationEnv && !required) {
    server.listen(port, onListening)
    return 'port'
  }

  if (listenPid !== String(process.pid)) {
    throw new Error(`systemd 监听 fd 的 LISTEN_PID 不匹配（当前进程 ${process.pid}）`)
  }
  if (listenFds !== '1') {
    throw new Error(`8BitGo 只接受一个 systemd 监听 fd，当前 LISTEN_FDS=${listenFds ?? '未设置'}`)
  }

  // 不让后续启动的子进程误继承 systemd 的激活标记；fd 3 仍由 Node HTTP server 持有。
  delete process.env.LISTEN_PID
  delete process.env.LISTEN_PIDFDID
  delete process.env.LISTEN_FDS
  delete process.env.LISTEN_FDNAMES
  // Node 的 fd 分支不读取 options.backlog；位置参数才会传给 listen(2)，避免默认 511 覆盖 socket unit 的 4096。
  server.listen({ fd: 3 }, 4096, onListening)
  return 'systemd'
}

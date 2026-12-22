/** 切换游戏时旧请求仍可能在途，只有当前操作才能解除自己的忙碌状态。 */
export function createSaveOperationGate<Owner>() {
  let active: { owner: Owner } | null = null
  return {
    busy: (owner: Owner) => active?.owner === owner,
    begin(owner: Owner) {
      if (active?.owner === owner) return null
      const operation = { owner }
      active = operation
      return operation
    },
    end(operation: { owner: Owner }) {
      if (active !== operation) return false
      active = null
      return true
    },
    resetFor(owner: Owner) {
      if (!active || active.owner === owner) return false
      active = null
      return true
    },
  }
}

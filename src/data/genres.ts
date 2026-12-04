import type { Genre } from '@/types'

export const genres: Genre[] = [
  { id: 'action', name: '动作', icon: '⚔️', description: '横版清关、砍杀冒险，手感与爽快感的极致。' },
  { id: 'adventure', name: '冒险', icon: '🗺️', description: '探索地图、解开谜题、寻找宝物。' },
  { id: 'beat-em-up', name: '清版动作', icon: '🥊', description: '一路向前迎战成群敌人，和朋友并肩闯关。' },
  { id: 'board', name: '棋盘', icon: '♟️', description: '棋类、麻将与经典桌面游戏，规则清晰，随时开局。' },
  { id: 'card', name: '卡牌', icon: '🃏', description: '构筑、出牌与博弈。' },
  { id: 'casino', name: '赌场', icon: '🎰', description: '老虎机、扑克与弹珠台等模拟赌场玩法，仅使用游戏内筹码。' },
  { id: 'casual', name: '休闲', icon: '🎈', description: '规则简单、节奏轻松，适合随时玩上一会儿。' },
  { id: 'fighting', name: '格斗', icon: '👊', description: '一对一对决，连招、立回与读心术。' },
  { id: 'kids', name: '儿童', icon: '🧸', description: '面向低龄玩家的轻松玩法与熟悉角色。' },
  { id: 'music', name: '音乐', icon: '🎵', description: '跟着节拍敲击，节奏游戏的魅力。' },
  { id: 'platformer', name: '平台跳跃', icon: '🏃', description: '跳跃、踩踏、收集，关卡设计的艺术。' },
  { id: 'puzzle', name: '益智', icon: '🧩', description: '方块、消除、逻辑，小巧却上头。' },
  { id: 'racing', name: '竞速', icon: '🏎️', description: '漂移、道具与冲线，速度与激情。' },
  { id: 'rpg', name: '角色扮演', icon: '🐉', description: '升级、装备、剧情与回合制战斗。' },
  { id: 'shooter', name: '射击', icon: '🔫', description: '弹幕、飞机与突突突，考验反应的时刻。' },
  { id: 'simulation', name: '模拟', icon: '🏙️', description: '经营、建造或还原真实活动，体验另一种人生。' },
  { id: 'sports', name: '体育', icon: '🏀', description: '滑雪、滑板、球类，运动的乐趣。' },
  { id: 'strategy', name: '策略', icon: '♟️', description: '排兵布阵、运筹帷幄，脑力的较量。' },
  { id: 'trivia', name: '问答', icon: '🧠', description: '知识问答、猜谜与快速抢答，考验记忆、常识和反应。' },
  { id: 'word', name: '文字', icon: '🔤', description: '打字、填词与文字谜题，考验词汇和反应。' },
]

export const genreMap: Record<string, Genre> = Object.fromEntries(genres.map((g) => [g.id, g]))

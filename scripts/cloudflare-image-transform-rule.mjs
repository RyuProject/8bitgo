#!/usr/bin/env node
/*
 * 打印 Cloudflare WAF 规则的请求体（JSON），改了封面宽度 / 质量 / 测速参数后用它更新规则：
 *
 *   node --experimental-strip-types --import ./scripts/helpers/ts-register.mjs \
 *     scripts/cloudflare-image-transform-rule.mjs > /tmp/rule.json
 *   cf rulesets account-rulesets list -z 8bitgo.com              # 找 http_request_firewall_custom 的 ruleset id
 *   cf rulesets account-rulesets get <ruleset-id> -z 8bitgo.com  # 找描述以 "Image transforms" 开头的规则 id
 *   cf rulesets account-rulesets rules update <rule-id> --ruleset-id <ruleset-id> -z 8bitgo.com --body "$(cat /tmp/rule.json)"
 *
 * 规则必须排在 "baidu" 那条 skip 规则之前：那条会跳过本 ruleset 余下的规则，伪造 Baiduspider UA 就能绕过。
 */
import { COVER_TRANSFORM_RULE_DESCRIPTION, coverTransformRuleExpression } from './lib/cover-transform-rule.mjs'

const expression = coverTransformRuleExpression()
if (expression.length > 4096) throw new Error(`规则表达式 ${expression.length} 字符，超过 Cloudflare 4096 上限；减少档位或拆规则`)
process.stdout.write(JSON.stringify({ action: 'block', description: COVER_TRANSFORM_RULE_DESCRIPTION, enabled: true, expression }) + '\n')

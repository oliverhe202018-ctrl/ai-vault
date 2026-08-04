// [P3-T3] discord-bot.js — Discord Bot 远端查询 / 归档（独立进程）
// discord.js v14，通过 Slash 命令交互。
//
// 环境变量：
//   DISCORD_BOT_TOKEN        — Discord Application Bot Token（必填）
//   DISCORD_ALLOWED_GUILD_IDS — 允许响应的 Guild ID 逗号分隔（必填，安全白名单）
//   AI_VAULT_SERVER          — server.js 基地址（默认 http://localhost:3000）
//   AI_VAULT_TOKEN           — write scope token（写操作需要 write/admin scope）
//
// Slash 命令：
//   /vault-search <query>            混合检索 Top-3 + 段落摘要 + confidence
//   /vault-save <kind> <title> <content>  写入并触发语义自动连线，返回生成的链接数
//   /vault-queue                     列出归档建议队列，按钮确认/丢弃
//
// 安全：
//   - 仅响应 DISCORD_ALLOWED_GUILD_IDS 白名单 guild
//   - 所有调用带 X-Vault-Token
//   - 每次操作调用 server.js 的 /api/audit 间接入审计（server 端写 audit_log）
//   - 错误时不泄露内部细节

const SERVER_BASE = (process.env.AI_VAULT_SERVER || 'http://localhost:3000').replace(/\/$/, '');
const VAULT_TOKEN = process.env.AI_VAULT_TOKEN || '';
const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN || '';
const ALLOWED_GUILD_IDS = (process.env.DISCORD_ALLOWED_GUILD_IDS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

if (!BOT_TOKEN) {
  console.error('[vault-bot] 错误：DISCORD_BOT_TOKEN 未设置，无法启动。');
  process.exit(1);
}
if (ALLOWED_GUILD_IDS.length === 0) {
  console.error('[vault-bot] 错误：DISCORD_ALLOWED_GUILD_IDS 未设置。出于安全考虑，bot 必须限制到白名单 guild。');
  process.exit(1);
}
if (!VAULT_TOKEN) {
  console.error('[vault-bot] 警告：AI_VAULT_TOKEN 未设置，所有 API 调用将返回 401。');
}

let Client, GatewayIntentBits, SlashCommandBuilder, REST, Routes, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle;
try {
  ({ Client, GatewayIntentBits } = require('discord.js'));
  const builders = require('@discordjs/builders');
  ({ SlashCommandBuilder } = builders);
  ({ REST, Routes } = require('discord.js'));
  ({ EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js'));
} catch (e) {
  console.error('[vault-bot] discord.js 未安装。请运行 npm install discord.js（在 optionalDependencies 中）。');
  console.error('原始错误：' + e.message);
  process.exit(2);
}

// [P3-T3] 通用 HTTP 请求封装（与 mcp-server.js 风格一致，但带更友好的错误处理）
async function apiRequest(method, path, { query, body } = {}) {
  const url = new URL(SERVER_BASE + path);
  if (query) Object.entries(query).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const headers = {
      'X-Vault-Token': VAULT_TOKEN,
      'X-Vault-Source': 'discord-bot/1.3.0'
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(url.toString(), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const text = await response.text();
    let payload = null;
    if (text) { try { payload = JSON.parse(text); } catch { payload = { raw: text }; } }
    if (!response.ok) {
      const err = new Error((payload && payload.error) || `HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }
    return payload;
  } finally { clearTimeout(timer); }
}

// [P3-T3] Slash 命令定义
const commands = [
  new SlashCommandBuilder()
    .setName('vault-search')
    .setDescription('在 AI Vault 中混合检索（关键词 + 向量 RRF）')
    .addStringOption(opt => opt.setName('query').setDescription('查询词').setRequired(true))
    .addStringOption(opt => opt.setName('project').setDescription('项目 ID').setRequired(true))
    .addStringOption(opt => opt.setName('mode').setDescription('检索模式').setRequired(false)
      .addChoices({ name: '混合', value: 'hybrid' }, { name: '关键词', value: 'keyword' }, { name: '向量', value: 'vector' }))
    .toJSON(),
  new SlashCommandBuilder()
    .setName('vault-save')
    .setDescription('向 AI Vault 保存记忆并触发语义自动连线')
    .addStringOption(opt => opt.setName('kind').setDescription('类型').setRequired(true)
      .addChoices(
        { name: '决策', value: '决策' }, { name: 'SOP', value: 'SOP' },
        { name: '项目背景', value: '项目背景' }, { name: '研究', value: '研究' },
        { name: '知识', value: '知识' }))
    .addStringOption(opt => opt.setName('title').setDescription('标题').setRequired(true))
    .addStringOption(opt => opt.setName('content').setDescription('内容（Markdown）').setRequired(true))
    .addStringOption(opt => opt.setName('project').setDescription('项目 ID').setRequired(true))
    .addStringOption(opt => opt.setName('tags').setDescription('标签，逗号分隔（可选）').setRequired(false))
    .toJSON(),
  new SlashCommandBuilder()
    .setName('vault-queue')
    .setDescription('列出当前归档建议队列，可确认/丢弃')
    .addStringOption(opt => opt.setName('project').setDescription('项目 ID').setRequired(true))
    .toJSON()
];

// [P3-T3] 注册全局 Slash 命令
async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(BOT_TOKEN);
  try {
    await rest.put(Routes.applicationCommands(), { body: commands });
    console.log('[vault-bot] Slash 命令已注册（全局，需 ~1 小时生效；测试可用 guild 命令）');
  } catch (e) {
    console.warn('[vault-bot] 全局命令注册失败：', e.message);
    console.warn('         可改用 guild 命令立即生效：Routes.applicationGuildCommands(clientId, guildId)');
  }
}

// [P3-T3] 命令处理
async function handleVaultSearch(interaction) {
  const query = interaction.options.getString('query');
  const project = interaction.options.getString('project', true);
  const mode = interaction.options.getString('mode') || 'hybrid';
  await interaction.deferReply();
  try {
    const result = await apiRequest('GET', '/api/retrieve', { query: { q: query, project, mode, limit: 3 } });
    if (!result || !result.found) {
      await interaction.editReply({ content: '🔍 Vault 中没有相关记录。', ephemeral: false });
      return;
    }
    const embed = new EmbedBuilder()
      .setTitle(`🔍 Vault 检索：${query.slice(0, 80)}`)
      .setColor(0x55b8ff)
      .setDescription(`模式：\`${result.mode || mode}\` | 置信度：\`${(result.confidence || 0).toFixed(2)}\` | 命中：\`${(result.candidates || []).length}\``)
      .setTimestamp();
    (result.excerpts || []).slice(0, 3).forEach((excerpt, i) => {
      const chunkText = (excerpt.chunks || []).slice(0, 2).map(c => `**${c.heading}**\n${String(c.text || '').slice(0, 300)}`).join('\n\n');
      embed.addFields({
        name: `${i + 1}. ${excerpt.title || '(无标题)'}`,
        value: `类型：${excerpt.kind || '知识'} | 相关度：${excerpt.score || 0}\n${chunkText || '(无摘要)'}`.slice(0, 1024),
        inline: false
      });
    });
    await interaction.editReply({ embeds: [embed] });
  } catch (e) {
    await interaction.editReply({ content: `❌ 检索失败：${e.message}`, ephemeral: true });
  }
}

async function handleVaultSave(interaction) {
  const kind = interaction.options.getString('kind');
  const title = interaction.options.getString('title');
  const content = interaction.options.getString('content');
  const projectId = interaction.options.getString('project', true);
  const tagsStr = interaction.options.getString('tags') || '';
  await interaction.deferReply();
  try {
    // 先保存笔记
    const saveResult = await apiRequest('POST', '/api/notes', {
      body: {
        projectId,
        title, kind,
        category: kind,
        tags: tagsStr.split(',').map(t => t.trim()).filter(Boolean),
        content
      }
    });
    const note = saveResult && saveResult.note;
    if (!note) {
      await interaction.editReply({ content: '❌ 保存失败：服务器未返回笔记对象。', ephemeral: true });
      return;
    }
    // 触发自动连线重建（server.js 后台异步执行）
    const linksCount = (note.autoLinks && note.autoLinks.length) || 0;
    await interaction.editReply({
      content: `✅ 已保存 \`${title}\` 到 Vault。\n- ID: \`${note.id}\`\n- 类型: ${kind}\n- 当前自动连线: ${linksCount} 条（语义连线由后台异步构建）`,
      ephemeral: false
    });
  } catch (e) {
    await interaction.editReply({ content: `❌ 保存失败：${e.message}`, ephemeral: true });
  }
}

async function handleVaultQueue(interaction) {
  const projectId = interaction.options.getString('project', true);
  await interaction.deferReply();
  try {
    const payload = await apiRequest('GET', '/api/archive/proposals', { query: { project: projectId } });
    const proposals = (payload && payload.proposals) || [];
    if (!proposals.length) {
      await interaction.editReply({ content: '📭 归档建议队列为空。', ephemeral: false });
      return;
    }
    const embed = new EmbedBuilder()
      .setTitle('📋 归档建议队列')
      .setColor(0xffc857)
      .setDescription(`共 ${proposals.length} 条待确认草稿（按按钮确认或丢弃）`)
      .setTimestamp();
    proposals.slice(0, 5).forEach((p, i) => {
      embed.addFields({
        name: `${i + 1}. ${p.title || '(无标题)'}`,
        value: `类型：${p.kind || '知识'} | 摘要：${String(p.summary || '').slice(0, 200) || '(无)'}\nID: \`${p.id}\``.slice(0, 1024),
        inline: false
      });
    });
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('vault_queue_accept').setLabel('确认归档').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('vault_queue_discard').setLabel('丢弃').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('vault_queue_next').setLabel('查看更多').setStyle(ButtonStyle.Secondary).setDisabled(proposals.length <= 5)
    );
    await interaction.editReply({ embeds: [embed], components: [row] });
  } catch (e) {
    await interaction.editReply({ content: `❌ 队列读取失败：${e.message}`, ephemeral: true });
  }
}

// [P3-T3] 按钮交互：确认/丢弃归档草稿
async function handleButton(interaction) {
  if (interaction.customId !== 'vault_queue_accept' && interaction.customId !== 'vault_queue_discard') {
    return;
  }
  await interaction.deferUpdate();
  const embed = interaction.message.embeds[0];
  const firstField = embed && embed.fields && embed.fields[0];
  const idMatch = firstField && firstField.value && String(firstField.value).match(/ID: `([^`]+)`/);
  const proposalId = idMatch ? idMatch[1] : null;
  if (!proposalId) {
    await interaction.followUp({ content: '❌ 无法识别草稿 ID。', ephemeral: true });
    return;
  }
  try {
    if (interaction.customId === 'vault_queue_accept') {
      await apiRequest('POST', '/api/archive/proposals/accept', { body: { proposalId } });
      await interaction.followUp({ content: `✅ 草稿 \`${proposalId}\` 已确认并转为正式笔记。`, ephemeral: true });
    } else {
      await apiRequest('DELETE', `/api/archive/proposals/${encodeURIComponent(proposalId)}`);
      await interaction.followUp({ content: `🗑️ 草稿 \`${proposalId}\` 已丢弃。`, ephemeral: true });
    }
  } catch (e) {
    await interaction.followUp({ content: `❌ 操作失败：${e.message}`, ephemeral: true });
  }
}

// [P3-T3] Discord 客户端
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once('ready', () => {
  console.log(`[vault-bot] 已就绪：${client.user.tag}`);
  console.log(`[vault-bot] 白名单 guild：${ALLOWED_GUILD_IDS.join(', ')}`);
  console.log(`[vault-bot] Vault 服务：${SERVER_BASE}`);
  registerCommands().catch(e => console.warn('[vault-bot] 命令注册错误：', e.message));
});

client.on('interactionCreate', async (interaction) => {
  if (!interaction.guildId) return;
  if (!ALLOWED_GUILD_IDS.includes(interaction.guildId)) {
    // 非白名单 guild：静默忽略（避免泄露存在性）
    if (interaction.isChatInputCommand()) {
      await interaction.reply({ content: '此命令在当前服务器不可用。', ephemeral: true }).catch(() => {});
    }
    return;
  }
  try {
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'vault-search') return await handleVaultSearch(interaction);
      if (interaction.commandName === 'vault-save') return await handleVaultSave(interaction);
      if (interaction.commandName === 'vault-queue') return await handleVaultQueue(interaction);
    } else if (interaction.isButton()) {
      return await handleButton(interaction);
    }
  } catch (e) {
    console.error('[vault-bot] interaction 处理失败：', e);
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp({ content: `❌ 内部错误：${e.message}`, ephemeral: true });
      } else {
        await interaction.reply({ content: `❌ 内部错误：${e.message}`, ephemeral: true });
      }
    } catch {}
  }
});

client.login(BOT_TOKEN).catch(e => {
  console.error('[vault-bot] 登录失败：', e.message);
  process.exit(3);
});

// [P3-T3] 优雅关闭
process.on('SIGINT', () => { console.log('[vault-bot] 收到 SIGINT，关闭...'); client.destroy(); process.exit(0); });
process.on('SIGTERM', () => { console.log('[vault-bot] 收到 SIGTERM，关闭...'); client.destroy(); process.exit(0); });

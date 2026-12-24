#!/usr/bin/env python3
"""Read selected Rust pi-worker evidence, never replay a check or print raw logs."""
import argparse
from contextlib import ExitStack
import os
import re
import stat

UNKNOWN = '未知'
LIMIT = 1024 * 1024
KEY = re.compile(r'[\w-][\w.-]*(?:/[\w-][\w.-]*)?')
# Public, short case labels and exit statuses only; no commands or free text.
FAILURE = re.compile(
    r'CHECK_FAIL assertion=([a-z][a-z0-9-]{0,23}) expected=([0-9]{1,3}) '
    r'observed=([0-9]{1,3}) repro=([a-z][a-z0-9-]{0,23})')
STAGES = {
    'fail': '段/单位验收', 'final-fail': '终检（可能随后修复）',
    'recheck-fail': '只重验', 'oob': '并行组越界检查',
    'unknown': '判不了', 'recheck-unknown': '只重验判不了',
}
EVENTS = set(STAGES) | {'pass', 'skip', 'start', 'resume', 'retry', 'gate',
                        'final-pass', 'recheck-pass', 'tamper'}


def evidence(root, path, metadata_only=False):
    """Anchor every lookup at an open directory; reject links even on a parent."""
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with ExitStack() as stack:
        parent = root
        try:
            for part in path.split('/')[:-1]:
                parent = os.open(part, flags | os.O_DIRECTORY, dir_fd=parent)
                stack.callback(os.close, parent)
            fd = os.open(path.split('/')[-1], flags, dir_fd=parent)
            stack.callback(os.close, fd)
        except FileNotFoundError:
            return '缺失', ''
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError('not a file')
        if not info.st_size or metadata_only:
            return ('存在' if info.st_size else '空'), ''
        offset = max(info.st_size - LIMIT, 0)
        data = os.pread(fd, LIMIT, offset)
        if offset:
            data = data.partition(b'\n')[2]
        return ('仅末尾 1 MiB' if offset else '已读'), data.decode('utf-8', 'replace')


def latest(chain, key):
    for line in reversed(chain.split('\n')):
        fields = line.split('\t', 3)
        if len(fields) == 4 and fields[1] == key and fields[2] in EVENTS:
            return fields[2], fields[3]
    return UNKNOWN, ''


def progress(text, key):
    for row in text.split('\n'):
        cells = [c.strip() for c in row.split('|')]
        if len(cells) != 6 or cells[2] not in {key, key + '（并行单位）'}:
            continue
        for status in ('验收未过', '终检未过', '停下：worker 报告验收漏洞',
                       '判不了', '通过', '已满足', '待做', '进行中', '验收中', '停下'):
            if cells[3].startswith(status):
                return status
    return UNKNOWN


def diagnose(root, key):
    seg = key.split('/')[0]
    log = f'checks/{key}.log'
    holes = f'holes/{key}.md'
    baseline = f'oob/{seg}.json'
    paths = ['chain.tsv', 'PROGRESS.md', log, holes, baseline]
    unit_rc = f'checks/{key}.rc'
    if '/' in key:
        paths.append(unit_rc)
    files = {p: evidence(root, p, p == baseline) for p in paths}
    chain = files['chain.tsv'][1]
    event, note = latest(chain, key)
    stage = STAGES.get(event, UNKNOWN)
    advice = '核对原契约、环境与检查器，用同一反例对照基线和产物，再决定修哪边。'
    if event == 'fail' and note.startswith('终检修复：'):
        stage = '终检修复'
    if event in ('final-fail', 'recheck-fail') and '发现段缺少通过记录或契约快照不符' in note:
        stage = '发现段证据核验'
        advice = '核对通过记录和 contracts/ 快照；当前日志可能来自旧验收。'
    elif event in ('unknown', 'recheck-unknown'):
        advice = '先核对 exit 77、环境和漏洞记录，不按 71 处理。'
    elif event in ('fail', 'final-fail', 'recheck-fail') and '验收超时' in note:
        stage += '（引擎记为超时）'
        advice = '核对耗时、资源和 --check-timeout，再判断是否需要改产物。'
    elif event not in STAGES:
        advice = '未确认该键失败；核对通知、轮次及其他单位，勿沿用旧失败。'

    print(f'{key}｜最近事件：{event}；失败阶段：{stage}；根因：未知（71 不等于实现错）')
    print('PROGRESS 同键状态：' + progress(files['PROGRESS.md'][1], key))
    for path, (state, _) in files.items():
        print(f'  {path}：{state}')
    check = re.search(r'验收退出码 ([0-9]{1,3})(?![0-9])', note)
    if check and event in ('fail', 'final-fail', 'recheck-fail'):
        print('chain.tsv 验收退出码：' + check[1])
    if unit_rc in files:
        rc = files[unit_rc][1].strip()
        print('并行单位退出码（非验收码，可能跨轮次）：' +
              (rc if re.fullmatch('[0-9]{1,3}', rc) else UNKNOWN))
    print('当前日志自报（未验证，可能跨轮次；复现仅为用例 ID）：')
    values = [UNKNOWN] * 4
    for line in reversed(files[log][1].split('\n')):
        if line.startswith('CHECK_FAIL '):
            match = FAILURE.fullmatch(line)
            if match and max(int(match[2]), int(match[3])) <= 255:
                values = match.groups()
            break
    print('断言：{}；期望：{}；观察：{}；复现：{}'.format(*values))
    print('下一步：' + advice)
    if any(line.startswith('验收漏洞：') for line in files[holes][1].split('\n')):
        print('有验收漏洞报告（可能已交付），先独立核实检查器。')
    if latest(chain, seg)[0] == 'oob':
        print('段级 oob（可能为历史记录）：查整组 diff 与 .paths 并集，不归责单个单位。')
    elif files[baseline][0] == '存在':
        print('oob 基线存在不代表越界；核对段级事件。')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run_dir')
    parser.add_argument('key', help='段或段/单位')
    args = parser.parse_args()
    if not KEY.fullmatch(args.key) or any(len(p.encode()) > 240 for p in args.key.split('/')):
        parser.error('键必须为安全的段或段/单位')
    try:
        if not args.run_dir:
            parser.error('run_dir 不能为空')
        root = os.open(args.run_dir.rstrip('/') or '/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            diagnose(root, args.key)
        finally:
            os.close(root)
    except (OSError, ValueError):
        parser.error('目录或证据不可安全读取（拒绝符号链接和非普通文件）')


if __name__ == '__main__':
    main()

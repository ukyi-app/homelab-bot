# 봇 이미지 계약(homelab 공유 차트와 app-build 기준, 템플릿 homelab-app-template Dockerfile의 Node판):
# - amd64 단일 빌드. app-build가 --platform linux/amd64로 부른다. 모델 CLI(claude·codex)는 npm의 linux-x64 패키지가 들어간다.
# - 작업자 실행기는 프로필로 고른다(WORKER_EXECUTOR, D-14). 이미지에는 지원하는 실행기 CLI를 모두
#   고정 버전으로 넣어, 준비된 프로필 사이 전환에 이미지 재빌드가 필요 없게 한다. 런타임에 CLI를 받거나 갱신하지 않는다.
# - test 단계가 있어야 한다. app-build가 --target test로 시험(npm ci → npm run check → npm test)을 돌린다.
# - 이미지 하나를 게시 서버와 작업자가 함께 쓴다(D2, 사용자 결정). 기본 CMD는 게시 서버이고,
#   sandbox 작업자는 command를 ["node", "dist/src/worker-main.js"]로 바꾼다. ENTRYPOINT는 비워 두어 command가 그대로 돈다.
# - 비root uid 65532(공유 차트 runAsUser). sandbox 작업자는 uid 10001로 돈다. 그래서 파일은 root 소유·누구나 읽기로 둔다.
# - 루트 파일시스템은 읽기 전용이다. 쓰기는 /tmp(emptyDir)와 작업자의 영속 공간(PVC)만 된다.
# - 기반 이미지는 digest로 고정한다. 이 저장소에는 Renovate가 없어 사람이 올린다. 두 FROM은 같은 Node 버전을 따라간다(.node-version, package.json engines).

# 시험·빌드 단계는 git·python3이 있는 full 이미지다. 작업 레인 시험이 git init과 non-dumpable 자식(python3)을 띄운다.
FROM docker.io/library/node:24.22.0-trixie@sha256:03795b45b3153ccaf7459e36c09d4e7ad6bdc08c5c2c2df1fce7e9f465c9103f AS deps
WORKDIR /app
# 시험은 비root(node, uid 1000)로 돈다. root면 같은 UID 프로세스 확인·파일 권한을 보는 시험이 실제 배치와 다르게 돈다.
RUN chown node:node /app
USER node
COPY --chown=node:node package.json package-lock.json .npmrc ./
RUN npm ci

# 저장소 파일까지 담은 단계. 실제 PostgreSQL 시험(.github/workflows/postgres.yaml)이 이 단계로 컨테이너를 띄운다.
FROM deps AS source
COPY --chown=node:node . .

FROM source AS test
RUN npm run check && npm test

FROM deps AS runtime
COPY --chown=node:node tsconfig.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node migrations ./migrations
# 실행 의존성만 남긴다(claude·codex 포함, package.json dependencies). 다른 UID가 읽고 실행하게, 그룹·기타 쓰기는 없게
# 권한을 맞춘다. 원본 파일의 모드(빌드 기계 umask)가 그대로 들어오지 않도록 최종 이미지에 넣는 것 전부에 건다.
RUN npm run build \
  && npm prune --omit=dev \
  && chmod -R a+rX,go-w node_modules dist package.json migrations

# CHANGE_PR 검증 실행기의 고정 Bun. homelab-smoke main이 쓰는 이미지와 같은 digest다. 올릴 때는 smoke 고정값·src/change-verifier.ts의 해시·VERIFIER_REVISION과 함께 올린다.
FROM docker.io/oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS verifier-bun
# 모드는 옮기기 전에 준다. 최종 단계의 RUN chmod는 파일을 새 층에 통째로 다시 적고, COPY --chmod는 새로 만드는 부모 폴더까지 0555로 만든다.
RUN chmod 0555 /usr/local/bin/bun

FROM docker.io/library/node:24.22.0-trixie-slim@sha256:a6155384446670e9719bdc4fd0ebe4d4b29fb32a8d6aa523da3547a6cfbcf22c
WORKDIR /app
# 작업 레인의 Claude 샌드박스(CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1)는 bubblewrap과 socat을 PATH에서 찾는다(DECISIONS T18 "(2) 파드
# 실측 결과와 대가 수용"). bwrap은 Debian 패키지 경로 /usr/bin/bwrap이어야 한다. 호스트 Ubuntu의 AppArmor bwrap 프로필이 이 경로에
# 붙어 user namespace·mount를 허용하고, 다른 경로면 호스트의 userns 제한에 걸려 샌드박스가 뜨지 않는다.
# 버전은 정확히 고정한다. Debian이 새 수정판을 내면 옛 버전이 미러에서 빠져 이 단계가 실패한다. 그때 버전을 올리고 T18 실측
# (VERIFICATION "T18 작업 레인 격리 파드 실측")을 다시 확인한다.
# git은 작업 레인이 고정 SHA 압축본을 푼 뒤 기준 커밋을 만드는 데 쓴다(D-15, task-workspace). slim 이미지에는 없다.
# 관리 설정(/etc/claude-code)은 --safe-mode로도 일부 남아 hook을 샌드박스 밖에서 돌릴 수 있다. 이미지에 없음을 빌드에서 확인한다.
# apt·dpkg의 기록과 ldconfig의 보조 캐시는 지은 시각을 담아, 남기면 꾸러미가 같아도 이 층이 판마다 달라진다.
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap=0.12.0-1~deb13u1 socat=1.8.0.3-1+deb13u1 git=1:2.47.3-0+deb13u1 \
  && rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log /var/cache/ldconfig/aux-cache \
  && test "$(command -v bwrap)" = /usr/bin/bwrap \
  && test "$(bwrap --version)" = "bubblewrap 0.12.0" \
  && socat -V | grep -q 'socat version 1.8.0.3 ' \
  && test "$(command -v git)" = /usr/bin/git \
  && test "$(git --version)" = "git version 2.47.3" \
  && test ! -e /etc/claude-code
# 원문 보관소가 두 폴더 잠금에 util-linux flock을 절대 경로 /usr/bin/flock으로 부른다(src/front-raw-store.ts). util-linux는 Debian 필수
# 패키지라 따로 설치하지 않고 기반 이미지 digest가 버전을 고정한다. 없으면 여기서 빌드가 멈춰 배포 전에 드러난다.
# 기반 이미지를 올려 버전이 바뀌면 이 값을 올리고 두 프로세스 잠금 시험(test/front-raw-purge.test.ts)을 다시 확인한다.
RUN test "$(command -v flock)" = /usr/bin/flock \
  && test "$(flock --version)" = "flock from util-linux 2.41.5"
COPY --from=runtime --chown=root:root /app/node_modules ./node_modules
# codex는 npm 래퍼(node 프로세스 하나 더)가 아니라 실제 실행 파일을 쓴다. 실행 파일은 자기 위치의 codex-package.json으로
# 번들(bwrap, rg)을 찾으므로 심링크로 둔다. 작업자는 /usr/local/bin/codex를 부르고 기동 때 버전을 다시 확인한다.
# 빌드 확인은 빈 /tmp를 HOME·CODEX_HOME으로 줘서 이미지에 Codex 파일을 남기지 않는다.
RUN ln -s /app/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex /usr/local/bin/codex \
  && test "$(env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp CODEX_HOME=/tmp codex --version 2>/dev/null)" = "codex-cli 0.163.0" \
  && test -z "$(ls -A /tmp)"
# claude도 npm 래퍼가 아니라 플랫폼 패키지의 실제 실행 파일을 쓴다. .npmrc의 ignore-scripts로 래퍼의 postinstall(실행 파일을
# 래퍼 자리에 복사)이 돌지 않으므로 직접 심링크한다(glibc 이미지라 linux-x64, musl 패키지는 설치되지 않는다).
# 작업자는 /usr/local/bin/claude를 부르고 기동 때 버전을 다시 확인한다. 빌드 확인은 빈 /tmp를 HOME·CLAUDE_CONFIG_DIR로 주고
# 업데이트·부가 통신을 끈 채 --version만 부른다(모델 호출·로그인 없음). 이미지에 Claude 설정 파일을 남기지 않는다.
RUN ln -s /app/node_modules/@anthropic-ai/claude-code-linux-x64/claude /usr/local/bin/claude \
  && test "$(env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp CLAUDE_CONFIG_DIR=/tmp TMPDIR=/tmp DISABLE_UPDATES=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 claude --version 2>/dev/null)" = "2.1.308 (Claude Code)" \
  && test -z "$(ls -A /tmp)"
# 검증 실행기만 쓰는 Bun. 런타임에 받지 않는다. 해시는 GitHub 릴리스 bun-linux-x64.zip(SHASUMS256 94559b3b…66eb) 안의 실행 파일과 위 이미지의 실행 파일이 같음을 확인한 값이고,
# 실행기가 띄우기 전에 같은 값으로 다시 대조한다. 빌드 확인은 빈 /tmp를 HOME으로 줘서 이미지에 Bun 파일을 남기지 않는다.
COPY --from=verifier-bun --chown=root:root /usr/local/bin/bun /opt/verifier/bun-1.4.5/bun
RUN test "$(stat -c '%u:%g:%a' /opt/verifier/bun-1.4.5/bun)" = 0:0:555 \
  && test "$(sha256sum /opt/verifier/bun-1.4.5/bun | cut -d' ' -f1)" = f05d28a3862f4b84395c7fa32480b835dd47482e80b7e7a49a115227f0c06083 \
  && test "$(env -i HOME=/tmp TMPDIR=/tmp /opt/verifier/bun-1.4.5/bun --version)" = 1.4.5 \
  && test -z "$(ls -A /tmp)"
# 판마다 바뀌는 앱 코드는 맨 뒤에 둔다. 아래 층이 바뀌면 그 위의 층은 내용이 같아도 노드에 새로 풀린다.
# 게시 서버 마이그레이션이 dist/src/database.js 기준 ../../migrations를 읽는다.
COPY --from=runtime --chown=root:root /app/migrations ./migrations
COPY --from=runtime --chown=root:root /app/package.json ./
COPY --from=runtime --chown=root:root /app/dist/src ./dist/src
USER 65532:65532
EXPOSE 8080 8081 8082 8083
ENTRYPOINT []
CMD ["node", "dist/src/main.js"]

import { useState, useRef } from "react";
import Head from "next/head";

function loadScript(src, globalName) {
  return new Promise((resolve, reject) => {
    if (window[globalName]) return resolve(window[globalName]);
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve(window[globalName]);
    s.onerror = reject;
    document.head.appendChild(s);
  });
}

async function extractPptxText(file) {
  const JSZip = await loadScript("https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js", "JSZip");
  const zip = await JSZip.loadAsync(file);
  let allText = "";
  const slideFiles = Object.keys(zip.files)
    .filter(n => n.match(/ppt\/slides\/slide\d+\.xml$/))
    .sort((a, b) => parseInt(a.match(/slide(\d+)/)[1]) - parseInt(b.match(/slide(\d+)/)[1]));
  for (let i = 0; i < slideFiles.length; i++) {
    const xml = await zip.files[slideFiles[i]].async("string");
    const texts = [...xml.matchAll(/<a:t[^>]*>([^<]+)<\/a:t>/g)].map(m => m[1]);
    const t = texts.join(" ").trim();
    if (t) allText += `\n[슬라이드 ${i + 1}]\n${t}\n`;
  }
  return allText;
}

async function extractPptxImages(file, maxCount = 4) {
  const JSZip = await loadScript("https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js", "JSZip");
  const zip = await JSZip.loadAsync(file);
  const mediaFiles = Object.keys(zip.files)
    .filter(n => n.match(/ppt\/media\/image\d+\.(png|jpg|jpeg|gif|webp)$/i))
    .slice(0, maxCount);
  const images = [];
  for (const path of mediaFiles) {
    const ext = path.split(".").pop().toLowerCase();
    const mimeMap = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
    const mime = mimeMap[ext] || "image/png";
    const data = await zip.files[path].async("base64");
    const resized = await resizeBase64(data, mime);
    images.push({ data: resized, mime: "image/jpeg", name: path.split("/").pop() });
  }
  return images;
}

function resizeBase64(b64, mime, maxW = 800, quality = 0.75) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onerror = reject;
    img.onload = () => {
      const scale = Math.min(1, maxW / img.width);
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", quality).split(",")[1]);
    };
    img.src = `data:${mime};base64,${b64}`;
  });
}

function fileToBase64(file, maxW = 1024, quality = 0.8) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        const scale = Math.min(1, maxW / img.width);
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", quality).split(",")[1]);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function repairJson(raw) {
  let clean = raw.replace(/```json|```/g, "").trim();
  try { return JSON.parse(clean); } catch {}
  try {
    const last = clean.lastIndexOf("},");
    if (last !== -1) return JSON.parse(clean.slice(0, last + 1) + "]}");
  } catch {}
  const sm = clean.match(/"summary"\s*:\s*"([^"]+)"/);
  return { summary: sm ? sm[1] + " (일부 항목 누락)" : "파싱 실패", items: [] };
}

async function callClaude(sbText, sbImages, implImages, projName) {
  const systemPrompt = `당신은 게임 웹페이지 QA 전문가입니다.
스토리보드(SB)의 텍스트, SB에 첨부된 이미지, 그리고 실제 구현 스크린샷을 비교합니다.

[비교 원칙]
1. 텍스트는 한 글자 단위로 정밀 비교하세요. '명예'와 '영예', '크라운'과 'CROWN' 같은 한 글자 차이도 반드시 잡아냅니다.
2. SB 이미지에 포함된 UI 레이아웃, 버튼 텍스트, 배너 문구 등을 실제 구현 이미지와 비교하세요.
3. 메뉴 항목 순서, 날짜 표기 형식, 숫자 값도 정확히 비교하세요.
4. 오탈자, 맞춤법 차이, 대소문자 차이를 모두 error로 분류하세요.

반드시 JSON 형식으로만 응답하세요. 마크다운 코드블록 없이 순수 JSON만 출력하세요.
형식:
{
  "summary": "전체 비교 요약 (2-3문장)",
  "items": [
    {
      "id": 1,
      "page": "페이지명",
      "category": "텍스트|이미지|레이아웃|메뉴|날짜|오탈자|기타",
      "sb_content": "SB에 명시된 내용 (60자 이내)",
      "actual_content": "실제 구현에서 확인된 내용 (60자 이내)",
      "status": "ok|warn|error",
      "note": "권장 조치 (40자 이내)"
    }
  ]
}`;

  const userContent = [
    {
      type: "text",
      text: `프로젝트: ${projName}

[SB 텍스트 전문 - 한 글자도 빠짐없이 정밀 비교하세요]
${sbText.slice(0, 6000)}

아래에 이미지를 순서대로 첨부합니다.
- 먼저 SB에 포함된 이미지 ${sbImages.length}장
- 그 다음 실제 구현 스크린샷 ${implImages.length}장

텍스트는 한 글자 단위로, 이미지는 SB 이미지와 구현 이미지를 대응시켜 비교해주세요.`,
    },
    ...sbImages.map(img => ({
      type: "image",
      source: { type: "base64", media_type: img.mime, data: img.data },
    })),
    ...(sbImages.length > 0 ? [{ type: "text", text: `--- 위 ${sbImages.length}장: SB 내부 이미지 / 아래 ${implImages.length}장: 실제 구현 스크린샷 ---` }] : []),
    ...implImages.map(b64 => ({
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: b64 },
    })),
  ];

  const resp = await fetch("/api/analyze", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 8000,
      system: systemPrompt,
      messages: [{ role: "user", content: userContent }],
    }),
  });

  if (!resp.ok) {
    let msg = `API 오류 ${resp.status}`;
    try { const e = await resp.json(); msg += `: ${e.error?.message || JSON.stringify(e)}`; } catch {}
    throw new Error(msg);
  }
  const data = await resp.json();
  const raw = data.content.filter(c => c.type === "text").map(c => c.text).join("");
  return repairJson(raw);
}

const ST = {
  ok:    { label: "일치",   emoji: "✅", color: "#00C48C", bg: "rgba(0,196,140,0.1)",  border: "rgba(0,196,140,0.25)" },
  warn:  { label: "주의",   emoji: "⚠️", color: "#F5A623", bg: "rgba(245,166,35,0.1)", border: "rgba(245,166,35,0.25)" },
  error: { label: "불일치", emoji: "❌", color: "#F05252", bg: "rgba(240,82,82,0.1)",  border: "rgba(240,82,82,0.25)" },
};

const STEP_LABELS = [
  "SB 텍스트 추출 중...",
  "SB 내부 이미지 추출 중...",
  "구현 이미지 인코딩 중...",
  "Claude AI 정밀 비교 중...",
];

export default function Home() {
  const [sbFile, setSbFile]           = useState(null);
  const [imgFiles, setImgFiles]       = useState([]);
  const [projName, setProjName]       = useState("");
  const [author, setAuthor]           = useState("");
  const [date, setDate]               = useState(new Date().toISOString().slice(0, 10));
  const [steps, setSteps]             = useState([null, null, null, null]);
  const [running, setRunning]         = useState(false);
  const [result, setResult]           = useState(null);
  const [sbImgCount, setSbImgCount]   = useState(0);
  const [error, setError]             = useState("");
  const [filter, setFilter]           = useState("all");
  const [sbDrag, setSbDrag]           = useState(false);
  const [imgDrag, setImgDrag]         = useState(false);
  const resultRef                     = useRef(null);

  const setStep = (i, s) => setSteps(p => { const n = [...p]; n[i] = s; return n; });

  async function run() {
    if (!sbFile || !imgFiles.length) return;
    setRunning(true); setError(""); setResult(null); setFilter("all"); setSteps([null, null, null, null]);
    try {
      setStep(0, "active");
      const sbText = await extractPptxText(sbFile);
      setStep(0, "done");

      setStep(1, "active");
      const sbImages = await extractPptxImages(sbFile, 4);
      setSbImgCount(sbImages.length);
      setStep(1, "done");

      setStep(2, "active");
      const implB64s = await Promise.all(imgFiles.slice(0, 5).map(f => fileToBase64(f)));
      setStep(2, "done");

      setStep(3, "active");
      const r = await callClaude(sbText, sbImages, implB64s, projName || "프로젝트");
      setResult(r);
      setStep(3, "done");
      setTimeout(() => resultRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 150);
    } catch (e) {
      setError(e.message);
      setSteps(p => p.map(s => s === "active" ? "error" : s));
    } finally {
      setRunning(false);
    }
  }

  const items    = result?.items || [];
  const okCnt    = items.filter(i => i.status === "ok").length;
  const warnCnt  = items.filter(i => i.status === "warn").length;
  const errCnt   = items.filter(i => i.status === "error").length;
  const filtered = filter === "all" ? items : items.filter(i => i.status === filter);
  const canRun   = !running && sbFile && imgFiles.length > 0;

  return (
    <>
      <Head>
        <title>SB × 이미지 AI 비교 분석기</title>
        <meta name="description" content="스토리보드와 실제 구현 이미지를 AI로 자동 비교 분석합니다." />
        <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+KR:wght@400;500;700;900&display=swap" rel="stylesheet" />
      </Head>

      <style>{`
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { background: #0C0C16; }
        input, button { font-family: inherit; }
        input[type=date]::-webkit-calendar-picker-indicator { filter: invert(.5); }
        ::placeholder { color: #363650; }
        @keyframes spin { to { transform: rotate(360deg); } }
        @keyframes fadeUp { from { opacity:0; transform:translateY(10px); } to { opacity:1; transform:translateY(0); } }
        .row:hover { background: #161622 !important; }
        .stat-btn:hover { filter: brightness(1.1); }
      `}</style>

      <div style={{ fontFamily: "'Noto Sans KR',system-ui,sans-serif", background: "#0C0C16", minHeight: "100vh", color: "#E0E0F0", fontSize: 13 }}>

        {/* 헤더 */}
        <div style={{ borderBottom: "1px solid #18182A", padding: "0 32px", display: "flex", alignItems: "center", gap: 10, height: 54 }}>
          <div style={{ width: 30, height: 30, borderRadius: 7, background: "linear-gradient(135deg,#7C6AF7,#E040B4)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 15 }}>🔍</div>
          <span style={{ fontWeight: 700, fontSize: 15 }}>SB 비교 분석기</span>
          <span style={{ fontSize: 9, color: "#7C6AF7", border: "1px solid #7C6AF7", borderRadius: 20, padding: "1px 7px", letterSpacing: 1 }}>AI</span>
          <span style={{ marginLeft: "auto", fontSize: 12, color: "#36365A" }}>Powered by Claude</span>
        </div>

        <div style={{ maxWidth: 1100, margin: "0 auto", padding: "32px 32px 60px" }}>

          {/* 업로드 */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14, marginBottom: 16 }}>
            <Zone icon="📋" label="SB 파일" sub=".pptx — 텍스트 + 내부 이미지 자동 추출" accept=".pptx"
              drag={sbDrag} fileInfo={sbFile?.name}
              onDragOver={() => setSbDrag(true)} onDragLeave={() => setSbDrag(false)}
              onDrop={e => { setSbDrag(false); const f = e.dataTransfer.files[0]; if (f) setSbFile(f); }}
              onChange={e => { const f = e.target.files[0]; if (f) setSbFile(f); }} />
            <Zone icon="🖼" label="실제 구현 스크린샷" sub="png/jpg · 최대 5장" accept="image/*" multiple
              drag={imgDrag} fileInfo={imgFiles.length ? `${imgFiles.length}장 선택됨` : null}
              onDragOver={() => setImgDrag(true)} onDragLeave={() => setImgDrag(false)}
              onDrop={e => { setImgDrag(false); setImgFiles(Array.from(e.dataTransfer.files).slice(0, 5)); }}
              onChange={e => setImgFiles(Array.from(e.target.files).slice(0, 5))} />
          </div>

          {/* 비교 범위 안내 */}
          <div style={{ background: "#10101C", border: "1px solid #1E1E30", borderRadius: 10, padding: "10px 18px", marginBottom: 18, display: "flex", gap: 28, flexWrap: "wrap" }}>
            {[
              ["🔤", "텍스트 정밀 비교", "한 글자 단위 오탈자·맞춤법 포함"],
              ["🖼", "SB 이미지 ↔ 구현 이미지", "레이아웃·리소스 이미지 대조"],
              ["📋", "메뉴·날짜·숫자", "순서·형식·값 확인"],
            ].map(([icon, title, sub]) => (
              <div key={title} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 16 }}>{icon}</span>
                <div>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "#B0B0D0" }}>{title}</div>
                  <div style={{ fontSize: 10, color: "#50507A" }}>{sub}</div>
                </div>
              </div>
            ))}
          </div>

          {/* 정보 입력 */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 150px", gap: 12, marginBottom: 16 }}>
            <Inp label="프로젝트명" value={projName} onChange={e => setProjName(e.target.value)} placeholder="예) V4 시즌19 CROWN" />
            <Inp label="담당자" value={author} onChange={e => setAuthor(e.target.value)} placeholder="이름" />
            <Inp label="기준일" value={date} onChange={e => setDate(e.target.value)} type="date" />
          </div>

          {/* 실행 버튼 */}
          <button onClick={run} disabled={!canRun} style={{
            width: "100%", padding: "14px", borderRadius: 10, border: "none", fontWeight: 700, fontSize: 15,
            cursor: canRun ? "pointer" : "not-allowed", marginBottom: 24,
            background: canRun ? "linear-gradient(135deg,#7C6AF7,#C040B4)" : "#14141E",
            color: canRun ? "#fff" : "#30304A", transition: "all .2s",
          }}>
            {running
              ? <span style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8 }}>
                  <span style={{ width: 14, height: 14, border: "2px solid #555", borderTopColor: "#fff", borderRadius: "50%", animation: "spin .8s linear infinite", display: "inline-block" }} />
                  분석 중...
                </span>
              : "🤖  AI 정밀 비교 분석 시작"}
          </button>

          {/* 스텝 */}
          {steps.some(s => s !== null) && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 28 }}>
              {STEP_LABELS.map((label, i) => {
                const s = steps[i];
                const c = s === "done" ? "#00C48C" : s === "active" ? "#7C6AF7" : s === "error" ? "#F05252" : "#252535";
                const displayLabel = i === 1 && s === "done" && sbImgCount > 0
                  ? `SB 내부 이미지 ${sbImgCount}장 추출 완료`
                  : label;
                return (
                  <div key={i} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 16px", background: "#10101C", border: `1px solid ${c}`, borderRadius: 9, opacity: s ? 1 : 0.25, transition: "all .3s" }}>
                    <span style={{ width: 20, height: 20, borderRadius: "50%", background: c, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 10, fontWeight: 700, color: "#fff", flexShrink: 0 }}>
                      {s === "done" ? "✓" : s === "error" ? "✗" : i + 1}
                    </span>
                    <span style={{ fontSize: 13, color: s === "done" ? "#00C48C" : s === "error" ? "#F05252" : "#6060A0" }}>{displayLabel}</span>
                  </div>
                );
              })}
            </div>
          )}

          {/* 에러 */}
          {error && (
            <div style={{ background: "rgba(240,82,82,0.08)", border: "1px solid rgba(240,82,82,0.25)", borderRadius: 9, padding: "12px 16px", marginBottom: 24, color: "#F05252" }}>
              ⚠️ {error}
            </div>
          )}

          {/* 결과 */}
          {result && (
            <div ref={resultRef}>
              <div style={{ marginBottom: 24 }}>
                <div style={{ fontSize: 20, fontWeight: 900, letterSpacing: "-0.5px", marginBottom: 4 }}>{projName || "분석 결과"}</div>
                <div style={{ fontSize: 12, color: "#50507A", marginBottom: 14 }}>{date} · {author || "-"} · 총 {items.length}개 항목</div>
                <div style={{ background: "#10101C", border: "1px solid #1E1E30", borderRadius: 10, padding: "14px 16px" }}>
                  <div style={{ fontSize: 10, color: "#7C6AF7", fontWeight: 700, marginBottom: 6, letterSpacing: 1 }}>🤖  AI 요약</div>
                  <div style={{ fontSize: 13, color: "#7070A0", lineHeight: 1.7 }}>{result.summary}</div>
                </div>
              </div>

              {/* 통계 카드 */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 12, marginBottom: 20 }}>
                {[
                  { label: "전체", val: items.length, color: "#7C6AF7", f: "all" },
                  { label: "✅ 일치", val: okCnt, color: "#00C48C", f: "ok" },
                  { label: "⚠️ 주의", val: warnCnt, color: "#F5A623", f: "warn" },
                  { label: "❌ 불일치", val: errCnt, color: "#F05252", f: "error" },
                ].map(({ label, val, color, f }) => (
                  <button key={f} className="stat-btn" onClick={() => setFilter(f)} style={{
                    padding: "16px 18px", borderRadius: 12, border: `1px solid ${filter === f ? color : "#1A1A28"}`,
                    background: filter === f ? `${color}14` : "#10101C", cursor: "pointer", textAlign: "left", fontFamily: "inherit", transition: "all .2s",
                  }}>
                    <div style={{ fontSize: 28, fontWeight: 900, color, lineHeight: 1, marginBottom: 5 }}>{val}</div>
                    <div style={{ fontSize: 11, color: "#40406A" }}>{label}</div>
                    <div style={{ marginTop: 10, height: 2, borderRadius: 1, background: "#1A1A28" }}>
                      <div style={{ height: "100%", width: `${items.length ? (val / items.length) * 100 : 0}%`, background: color, borderRadius: 1, transition: "width .5s" }} />
                    </div>
                  </button>
                ))}
              </div>

              {/* 카테고리 분포 */}
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }}>
                {Object.entries(items.reduce((acc, i) => { acc[i.category] = (acc[i.category] || 0) + 1; return acc; }, {}))
                  .map(([cat, cnt]) => (
                    <span key={cat} style={{ fontSize: 11, color: "#7070A0", background: "#14141E", border: "1px solid #252535", borderRadius: 20, padding: "3px 10px" }}>
                      {cat} {cnt}
                    </span>
                  ))}
              </div>

              {/* 필터 탭 */}
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 14 }}>
                {["all", "ok", "warn", "error"].map(f => {
                  const map = { all: ["전체", items.length, "#7C6AF7"], ok: ["일치", okCnt, "#00C48C"], warn: ["주의", warnCnt, "#F5A623"], error: ["불일치", errCnt, "#F05252"] };
                  const [lbl, cnt, clr] = map[f];
                  return (
                    <button key={f} onClick={() => setFilter(f)} style={{
                      padding: "4px 14px", borderRadius: 20, border: `1px solid ${filter === f ? clr : "#252535"}`,
                      background: filter === f ? `${clr}14` : "transparent", color: filter === f ? clr : "#50507A",
                      fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", transition: "all .2s",
                    }}>
                      {lbl} {cnt}
                    </button>
                  );
                })}
                <span style={{ marginLeft: "auto", fontSize: 12, color: "#363650" }}>{filtered.length}개</span>
              </div>

              {/* 카드 목록 */}
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {filtered.map((item, idx) => {
                  const st = ST[item.status] || ST.warn;
                  return (
                    <div key={item.id} className="row" style={{
                      background: "#10101C", border: `1px solid ${st.border}`, borderRadius: 12,
                      padding: "16px 20px", display: "grid",
                      gridTemplateColumns: "30px 130px 80px 1fr 1fr 92px",
                      gap: 0, alignItems: "start", transition: "background .15s",
                      animation: `fadeUp .3s ease ${idx * .04}s both`,
                    }}>
                      <div style={{ fontSize: 11, fontWeight: 700, color: "#28284A", paddingTop: 2 }}>{String(item.id).padStart(2, "0")}</div>
                      <div style={{ paddingRight: 12 }}>
                        <div style={{ fontWeight: 700, lineHeight: 1.4, fontSize: 12 }}>{item.page}</div>
                      </div>
                      <div style={{ paddingRight: 12 }}>
                        <span style={{ fontSize: 10, color: "#50507A", background: "#181828", borderRadius: 4, padding: "2px 7px" }}>{item.category}</span>
                      </div>
                      <div style={{ paddingRight: 16 }}>
                        <div style={{ fontSize: 10, color: "#36365A", fontWeight: 700, marginBottom: 4, letterSpacing: .8 }}>SB</div>
                        <div style={{ fontSize: 12, color: "#7070A0", lineHeight: 1.6 }}>{item.sb_content}</div>
                      </div>
                      <div style={{ paddingRight: 14 }}>
                        <div style={{ fontSize: 10, color: "#36365A", fontWeight: 700, marginBottom: 4, letterSpacing: .8 }}>실제 구현</div>
                        <div style={{ fontSize: 12, color: item.status === "error" ? st.color : "#7070A0", lineHeight: 1.6 }}>{item.actual_content}</div>
                        {item.note && item.status !== "ok" && (
                          <div style={{ marginTop: 6, fontSize: 11, color: "#F5A623", display: "flex", gap: 4 }}>
                            <span style={{ flexShrink: 0 }}>💡</span><span>{item.note}</span>
                          </div>
                        )}
                      </div>
                      <div style={{ display: "flex", justifyContent: "flex-end", paddingTop: 1 }}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "5px 11px", borderRadius: 20, background: st.bg, border: `1px solid ${st.border}`, color: st.color, fontSize: 11, fontWeight: 700, whiteSpace: "nowrap" }}>
                          {st.emoji} {st.label}
                        </span>
                      </div>
                    </div>
                  );
                })}
                {filtered.length === 0 && (
                  <div style={{ textAlign: "center", padding: "56px 0", color: "#363650" }}>
                    <div style={{ fontSize: 28, marginBottom: 10 }}>🎉</div>
                    <div style={{ fontWeight: 600 }}>해당 상태의 항목이 없습니다</div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function Zone({ icon, label, sub, accept, multiple, drag, fileInfo, onDragOver, onDragLeave, onDrop, onChange }) {
  return (
    <div onDragOver={e => { e.preventDefault(); onDragOver(); }} onDragLeave={onDragLeave}
      onDrop={e => { e.preventDefault(); onDrop(e); }}
      style={{ border: `2px dashed ${fileInfo ? "#00C48C" : drag ? "#7C6AF7" : "#252535"}`, borderRadius: 12, padding: "18px 20px", background: fileInfo ? "rgba(0,196,140,0.04)" : drag ? "rgba(124,106,247,0.06)" : "#0C0C16", position: "relative", cursor: "pointer", transition: "all .2s", display: "flex", alignItems: "center", gap: 14 }}>
      <input type="file" accept={accept} multiple={multiple} onChange={onChange} style={{ position: "absolute", inset: 0, opacity: 0, cursor: "pointer" }} />
      <span style={{ fontSize: 22, flexShrink: 0 }}>{icon}</span>
      <div>
        <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 3, color: fileInfo ? "#00C48C" : "#E0E0F0" }}>
          {fileInfo ? `✓  ${fileInfo}` : label}
        </div>
        <div style={{ fontSize: 11, color: "#363650" }}>{sub}</div>
      </div>
    </div>
  );
}

function Inp({ label, value, onChange, placeholder, type = "text" }) {
  return (
    <div>
      <label style={{ display: "block", fontSize: 11, fontWeight: 600, color: "#50507A", marginBottom: 6, letterSpacing: .5 }}>{label}</label>
      <input type={type} value={value} onChange={onChange} placeholder={placeholder}
        style={{ width: "100%", background: "#0C0C16", border: "1px solid #252535", borderRadius: 9, padding: "10px 12px", color: "#E0E0F0", fontSize: 13, outline: "none" }} />
    </div>
  );
}

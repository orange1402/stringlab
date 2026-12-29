# StringLab — 弦樂演奏診斷與精練工作站

專為音樂班弦樂獨奏與室內樂重奏設計的純瀏覽器音訊分析與練習網頁工具，免安裝、開啟即可在電腦或平板使用（所有音訊皆於瀏覽器本機運算）。

## 核心功能

1. **整首體檢與 4–8 小節重點段落定位**
   - 支援現場靜音待機錄音（看呼吸自然起音，自動跳過開頭雜音從音樂起點分析）與上傳 `.mp3 / .wav / .m4a` 錄音檔。
   - 支援匯入 `MusicXML (.xml / .mxl)` 五線譜（含分譜切換、縮放、DTW 自動對齊與點小節校準），並內建海頓《C 大調弦樂四重奏 Op. 33 No. 3「鳥」》第四樂章（標準 171 小節／展開反覆 207 小節）。
   - 自動挑出最值得優先修正的 3 個 4–8 小節段落，明確標出偏高／偏低音分、趕拍／拖拍幅度與起音顆粒狀態。
2. **練習段落精修工具**
   - **重聽這段（疊加穩定拍點）**：將穩定拍點疊加於學生錄音上循環播放，立刻聽出趕拍／拖拍位置。
   - **大拍／留白節拍器**：支援每拍響、只響每小節第 1 拍、每兩小節留白三種模式。
   - **定格對音**：即時顯示音名與偏高（+Xc）／偏低（-Xc）調整方向；團體排練模式同步提供本曲主音持續音（Drone）與四聲部疊音順序。
3. **同頁再錄 PK 與三分頁視覺對比**
   - 並排試聽練習前 vs. 練習後錄音。
   - 提供 **[音準對比]**、**[節奏對比]**、**[波形對比]** 三張高解析對比圖，一眼看懂進步幅度。

## 使用的開源技術

- [OpenSheetMusicDisplay](https://github.com/opensheetmusicdisplay/opensheetmusicdisplay) (BSD-3-Clause) — MusicXML 五線譜渲染
- [WaveSurfer.js](https://github.com/katspaugh/wavesurfer.js) (BSD-3-Clause) — 音訊波形視覺化
- [Meyda](https://github.com/meyda/meyda) (MIT) — 頻譜、動態與色度特徵萃取
- [Pitchy](https://github.com/ianprime0509/pitchy) (MIT) — 即時高精度音高偵測 (McLeod Pitch Method)
- [Tone.js](https://github.com/Tonejs/Tone.js) (MIT) — 毫秒級節拍器與持續音合成
- [Signalsmith Stretch](https://github.com/Signalsmith-Audio/signalsmith-stretch) (MIT) — WebAssembly 高音質變速不變調

## 本機開發

```bash
npm install
npm run dev
```

## 建置

```bash
npm run build
```

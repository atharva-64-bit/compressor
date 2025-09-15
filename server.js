// server.js
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const multer = require("multer");
const { exec } = require("child_process");
const path = require("path");
const fs = require("fs");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const upload = multer({ dest: "uploads/" });

app.use(express.static("public"));
app.use(express.urlencoded({ extended: true }));

// In-memory rooms store (prototype)
const rooms = {}; // roomId -> { password, teacherId, members: Set(socketId) }

function sendAndCleanupFile(res, filePath, cleanup = []) {
  res.download(filePath, (err) => {
    cleanup.forEach((p) => {
      try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch(_) {}
    });
  });
}

/* ---------------- Socket.io signaling ---------------- */
io.on("connection", socket => {
  console.log("socket connected:", socket.id);

  socket.on("create-room", ({ roomId, password }, cb) => {
    if (!roomId) return cb({ ok: false, reason: "roomId required" });
    if (rooms[roomId]) return cb({ ok: false, reason: "room exists" });

    rooms[roomId] = { password: password || "", teacherId: socket.id, members: new Set([socket.id]) };
    socket.join(roomId);
    socket.emit("room-created", { roomId });
    console.log(`Room created ${roomId} by ${socket.id}`);
    cb({ ok: true });
  });

  socket.on("join-room", ({ roomId, password }, cb) => {
    const r = rooms[roomId];
    if (!r) return cb({ ok: false, reason: "room not found" });
    if (r.password && r.password !== password) return cb({ ok: false, reason: "wrong password" });

    r.members.add(socket.id);
    socket.join(roomId);

    // inform new member of existing members
    const others = Array.from(r.members).filter(id => id !== socket.id);
    cb({ ok: true, peers: others, teacherId: r.teacherId });

    // notify others that someone joined
    socket.to(roomId).emit("peer-joined", { id: socket.id });
    console.log(`${socket.id} joined room ${roomId}`);
  });

  socket.on("signal", ({ to, data }) => {
    // forward SDP/ICE signals to specific peer
    if (!to) return;
    io.to(to).emit("signal", { from: socket.id, data });
  });

  socket.on("whiteboard-data", ({ roomId, payload }) => {
    // only teacher should send, server just forwards to room
    socket.to(roomId).emit("whiteboard-data", payload);
  });

  socket.on("screen-toggle", ({ roomId, on }) => {
    socket.to(roomId).emit("screen-toggle", { id: socket.id, on });
  });

  socket.on("chat", ({ roomId, text }) => {
    socket.to(roomId).emit("chat", { from: socket.id, text });
  });

  socket.on("leave-room", ({ roomId }) => {
    const r = rooms[roomId];
    if (!r) return;
    r.members.delete(socket.id);
    socket.leave(roomId);
    socket.to(roomId).emit("peer-left", { id: socket.id });
    if (r.teacherId === socket.id) {
      // end room: notify all and delete
      io.in(roomId).emit("room-ended");
      for (let m of r.members) {
        io.sockets.sockets.get(m)?.leave(roomId);
      }
      delete rooms[roomId];
      console.log(`Room ${roomId} ended (teacher left)`);
    }
  });

  socket.on("disconnect", () => {
    // remove from any rooms
    for (const [roomId, r] of Object.entries(rooms)) {
      if (r.members.has(socket.id)) {
        r.members.delete(socket.id);
        socket.to(roomId).emit("peer-left", { id: socket.id });
        if (r.teacherId === socket.id) {
          io.in(roomId).emit("room-ended");
          for (let m of r.members) {
            io.sockets.sockets.get(m)?.leave(roomId);
          }
          delete rooms[roomId];
          console.log(`Room ${roomId} ended (teacher disconnected)`);
        }
      }
    }
    console.log("socket disconnected:", socket.id);
  });
});

/* ---------------- Video compression endpoint ---------------- */
// POST /upload (field 'video'), optional field 'crf'
app.post("/upload", upload.single("video"), (req, res) => {
  if (!req.file) return res.status(400).send("No file uploaded");
  const input = req.file.path;
  const crf = req.body.crf || "28";
  const out = path.join("uploads", `compressed_${Date.now()}.mp4`);
  // re-encode video (video+audio) - simple safe command
  // limit resolution a bit to avoid huge outputs for students
  const cmd = `ffmpeg -y -i "${input}" -vcodec libx264 -crf ${crf} -preset veryfast -acodec aac -b:a 96k "${out}"`;
  exec(cmd, (err, stdout, stderr) => {
    try { fs.unlinkSync(input); } catch(e) {}
    if (err) {
      console.error("ffmpeg err:", stderr || err);
      return res.status(500).send("Compression failed");
    }
    // stream file as download
    res.setHeader("Content-Disposition", `attachment; filename="compressed.mp4"`);
    res.sendFile(path.resolve(out), (err2) => {
      try { fs.unlinkSync(out); } catch(e) {}
    });
  });
});

/* ---------------- Resource compression endpoint ---------------- */
// POST /upload-resource (field 'resource'), optional field 'pdfQuality' (ebook/screen/printer)
app.post("/upload-resource", upload.single("resource"), async (req, res) => {
  if (!req.file) return res.status(400).send("No file uploaded");

  const input = path.resolve(req.file.path); // absolute path
  const orig = req.file.originalname || "resource";
  const ext = path.extname(orig).toLowerCase();
  const workDir = path.resolve(path.dirname(input));

  const baseName = path.basename(orig, ext);
  const pdfPath = path.join(workDir, `${baseName}_${Date.now()}.pdf`);

  try {
    // 1. Handle conversion to PDF if PPT/PPTX
    if (ext === ".pdf") {
      fs.renameSync(input, pdfPath);
    } else if (ext === ".ppt" || ext === ".pptx") {
     const sofficePath = `"C:\\Program Files\\LibreOffice\\program\\soffice.exe"`; 
     const convertCmd = `${sofficePath} --headless --convert-to pdf --outdir "${workDir}" "${input}"`;
      await new Promise((resolve, reject) => {
        exec(convertCmd, (err) => {
          if (err) return reject(new Error("LibreOffice failed: " + err.message));

          const produced = path.join(workDir, `${path.basename(orig, ext)}.pdf`);
          if (fs.existsSync(produced)) {
            fs.renameSync(produced, pdfPath);
            try { fs.unlinkSync(input); } catch(_) {}
            resolve();
          } else {
            reject(new Error("LibreOffice did not generate output PDF"));
          }
        });
      });
    } else {
      try { fs.unlinkSync(input); } catch(_) {}
      return res.status(400).send("Unsupported file type (only PDF/PPT/PPTX allowed)");
    }

    // 2. Compress PDF with Ghostscript
    const quality = req.body.pdfQuality || "ebook";
    const qualityMap = { ebook: "/ebook", screen: "/screen", printer: "/printer" };
    const q = qualityMap[quality] || "/ebook";

    const outCompressed = path.join(workDir, `${baseName}_compressed_${Date.now()}.pdf`);
    const gsCmd = `gswin64c -sDEVICE=pdfwrite -dCompatibilityLevel=1.4 -dPDFSETTINGS=${q} -dNOPAUSE -dQUIET -dBATCH -sOutputFile="${outCompressed}" "${pdfPath}"`;

    await new Promise((resolve, reject) => {
      exec(gsCmd, (err) => {
        try { fs.unlinkSync(pdfPath); } catch(_) {}
        if (err) return reject(new Error("Ghostscript failed: " + err.message));
        if (!fs.existsSync(outCompressed)) return reject(new Error("Ghostscript did not produce output file"));
        resolve();
      });
    });

    // 3. Send compressed file
    res.setHeader("Content-Disposition", `attachment; filename="resource_compressed.pdf"`);
    res.sendFile(outCompressed, (err) => {
      try { fs.unlinkSync(outCompressed); } catch(_) {}
    });

  } catch (err) {
    try { if (fs.existsSync(input)) fs.unlinkSync(input); } catch(_) {}
    console.error("Resource compression error:", err.message);
    res.status(500).send("Resource compression failed: " + err.message);
  }
});


/* --------------- fallback route -------------- */
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("Server listening on", PORT));

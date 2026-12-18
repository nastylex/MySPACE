const { createServer } = require('http');
const { parse } = require('url');
const next = require('next');
const { Server } = require('socket.io');

const dev = process.env.NODE_ENV !== 'production';
const hostname = process.env.HOST || 'localhost';
const port = parseInt(process.env.PORT || '3000', 10);

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

// roomId -> Map<socketId, { name }>
const rooms = new Map();

function participantsIn(roomId) {
  const room = rooms.get(roomId);
  if (!room) return [];
  return Array.from(room.entries()).map(([id, info]) => ({ id, name: info.name }));
}

app.prepare().then(() => {
  const httpServer = createServer((req, res) => {
    const parsedUrl = parse(req.url, true);
    handle(req, res, parsedUrl);
  });

  const io = new Server(httpServer, {
    path: '/api/signal',
  });

  io.on('connection', (socket) => {
    let currentRoom = null;

    socket.on('join-room', (payload) => {
      const { roomId, name } = payload || {};
      if (typeof roomId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(roomId)) return;
      if (currentRoom === roomId) return;
      if (currentRoom) handleLeave(socket, currentRoom);
      const displayName = typeof name === 'string' ? name.trim().slice(0, 40) || 'Guest' : 'Guest';
      currentRoom = roomId;
      socket.join(roomId);

      if (!rooms.has(roomId)) rooms.set(roomId, new Map());
      const room = rooms.get(roomId);

      room.set(socket.id, { name: displayName });

      // Send an authoritative membership snapshot to every client, including the
      // newcomer, so the visible participant count stays in sync.
      io.to(roomId).emit('room-participants', participantsIn(roomId));

      // Tell everyone else a new peer joined.
      socket.to(roomId).emit('peer-joined', { id: socket.id, name: displayName });
    });

    socket.on('signal', (payload) => {
      const { to, data } = payload || {};
      if (!currentRoom || typeof to !== 'string' || !rooms.get(currentRoom)?.has(to) || to === socket.id || !data || !['offer', 'answer', 'candidate'].includes(data.type)) return;
      io.to(to).emit('signal', { from: socket.id, data });
    });

    socket.on('media-state', (payload) => {
      const { roomId, micOn, cameraOn } = payload || {};
      if (!currentRoom || roomId !== currentRoom || typeof micOn !== 'boolean' || typeof cameraOn !== 'boolean') return;
      socket.to(roomId).emit('media-state', { from: socket.id, micOn, cameraOn });
    });

    socket.on('chat-message', (payload) => {
      const { roomId, text } = payload || {};
      if (!currentRoom || roomId !== currentRoom || typeof text !== 'string') return;
      const trimmed = text.trim().slice(0, 2000);
      if (!trimmed) return;
      const displayName = rooms.get(currentRoom)?.get(socket.id)?.name || 'Guest';
      io.to(roomId).emit('chat-message', {
        from: socket.id,
        name: displayName,
        text: trimmed,
        at: Date.now(),
      });
    });

    socket.on('leave-room', () => {
      handleLeave(socket, currentRoom);
      currentRoom = null;
    });

    socket.on('disconnect', () => {
      handleLeave(socket, currentRoom);
    });
  });

  function handleLeave(socket, roomId) {
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (room) {
      room.delete(socket.id);
      if (room.size === 0) rooms.delete(roomId);
    }
    socket.to(roomId).emit('peer-left', { id: socket.id });
    socket.leave(roomId);
    io.to(roomId).emit('room-participants', participantsIn(roomId));
  }

  httpServer.listen(port, () => {
    console.log(`> MySPACE ready on http://${hostname}:${port}`);
  });
});

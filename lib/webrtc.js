const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

// Manages one RTCPeerConnection per remote participant (mesh topology).
// Whichever side already has an established room seat initiates the offer
// to a newcomer, so exactly one side ever calls createOffer per pair —
// that ordering rule is what keeps the two sides from racing each other.
export class PeerManager {
  constructor({ socket, onRemoteStream, onRemoteLeft, onConnectionState }) {
    this.socket = socket;
    this.onRemoteStream = onRemoteStream;
    this.onRemoteLeft = onRemoteLeft;
    this.onConnectionState = onConnectionState;
    this.peers = new Map(); // remoteId -> RTCPeerConnection
    this.localStream = null;
    this.pendingCandidates = new Map();
  }

  setLocalStream(stream) {
    this.localStream = stream;
    // Push the new/changed tracks (e.g. after a screen-share swap) to every open connection.
    for (const pc of this.peers.values()) {
      const senders = pc.getSenders();
      stream.getTracks().forEach((track) => {
        const sender = senders.find((s) => s.track && s.track.kind === track.kind);
        if (sender) sender.replaceTrack(track);
        else pc.addTrack(track, stream);
      });
    }
  }

  _createConnection(remoteId) {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => pc.addTrack(track, this.localStream));
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.socket.emit('signal', {
          to: remoteId,
          data: { type: 'candidate', candidate: event.candidate },
        });
      }
    };

    pc.ontrack = (event) => {
      this.onRemoteStream(remoteId, event.streams[0]);
    };

    pc.onconnectionstatechange = () => {
      this.onConnectionState?.(remoteId, pc.connectionState);
      if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) {
        // Leave cleanup to the explicit peer-left/leave-room path; a transient
        // "disconnected" can still recover, so we only log here.
      }
    };

    this.peers.set(remoteId, pc);
    return pc;
  }

  // Called by the side that was already in the room when `remoteId` joined.
  async initiateTo(remoteId) {
    if (this.peers.has(remoteId)) return;
    const pc = this._createConnection(remoteId);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.socket.emit('signal', { to: remoteId, data: { type: 'offer', sdp: offer } });
  }

  async handleSignal(fromId, data) {
    let pc = this.peers.get(fromId);

    if (data.type === 'offer') {
      if (!pc) pc = this._createConnection(fromId);
      await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      await this.flushCandidates(fromId, pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.socket.emit('signal', { to: fromId, data: { type: 'answer', sdp: answer } });
    } else if (data.type === 'answer') {
      if (pc) {
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        await this.flushCandidates(fromId, pc);
      }
    } else if (data.type === 'candidate') {
      if (!data.candidate) return;
      if (!pc || !pc.remoteDescription) {
        const queue = this.pendingCandidates.get(fromId) || [];
        if (queue.length < 128) queue.push(data.candidate);
        this.pendingCandidates.set(fromId, queue);
      } else {
        await pc.addIceCandidate(data.candidate).catch(console.warn);
      }
    }
  }

  async flushCandidates(id, pc) {
    const queue = this.pendingCandidates.get(id) || [];
    this.pendingCandidates.delete(id);
    for (const candidate of queue) await pc.addIceCandidate(candidate).catch(console.warn);
  }

  removePeer(remoteId) {
    this.pendingCandidates.delete(remoteId);
    const pc = this.peers.get(remoteId);
    if (pc) {
      pc.close();
      this.peers.delete(remoteId);
    }
    this.onRemoteLeft(remoteId);
  }

  closeAll() {
    for (const pc of this.peers.values()) pc.close();
    this.peers.clear();
    this.pendingCandidates.clear();
  }
}

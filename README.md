# MakeFriendship

A random 1-on-1 video chat web app. Meet and talk to new people instantly.

## Features

- Random stranger matching via WebRTC
- Live video and audio
- Text chat alongside video
- Skip / Next button to find a new match
- Report system for safety

## Tech Stack

- **Backend:** Node.js, Express, Socket.io
- **Frontend:** Vanilla HTML/CSS/JS
- **Video:** WebRTC with STUN (peer-to-peer)

## How to Run

### Prerequisites

- [Node.js](https://nodejs.org/) (v16 or later)

### Setup

```bash
# Clone the repo
git clone https://github.com/JhonnBretana/friendship-app.git
cd friendship-app

# Install dependencies
npm install

# Start the server
node server.js
```

The app runs at **http://localhost:3000**

### Testing locally

Open two browser tabs at `http://localhost:3000`, click **Start** on both, and they'll match with each other.

## Notes

- Requires HTTPS in production (browsers block camera/mic on plain HTTP except localhost)
- Uses Google's public STUN server — no TURN server configured, so some NAT/firewall setups may fail to connect
- All state is in-memory — restarting the server resets everything

## License

MIT

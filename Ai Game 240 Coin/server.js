const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.static(path.join(__dirname, 'public')));

// --- GAME STATE ---
let rooms = {};

// Helper: Generate Room Code
function makeId(length) {
    let result = '';
    const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    for (let i = 0; i < length; i++) result += characters.charAt(Math.floor(Math.random() * characters.length));
    return result;
}

io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    // 1. Create Room
    socket.on('create_room', ({ playerName, password }) => {
        const roomId = makeId(5);
        rooms[roomId] = {
            id: roomId,
            password: password,
            host: socket.id,
            players: [],
            gameState: 'LOBBY', // LOBBY, BETTING, RESULT, END
            round: 0,
            maxRounds: 6,
            scenarios: [],
            currentSafe: 0,
            currentTrue: 0,
            roundLogs: []
        };
        joinRoomLogic(socket, roomId, playerName);
    });

    // 2. Join Room
    socket.on('join_room', ({ roomId, password, playerName }) => {
        const room = rooms[roomId];
        if (!room) {
            socket.emit('error_msg', 'ไม่พบห้องนี้!');
            return;
        }
        if (room.password && room.password !== password) {
            socket.emit('error_msg', 'รหัสผ่านผิด!');
            return;
        }
        if (room.gameState !== 'LOBBY' && !isReconnect(room, playerName)) {
            socket.emit('error_msg', 'เกมเริ่มไปแล้ว!');
            return;
        }
        joinRoomLogic(socket, roomId, playerName);
    });

    function isReconnect(room, name) {
        return room.players.find(p => p.name === name && p.disconnected);
    }

    function joinRoomLogic(socket, roomId, name) {
        socket.join(roomId);
        const room = rooms[roomId];

        // Check if reconnecting
        let existingPlayer = room.players.find(p => p.name === name);
        if (existingPlayer) {
            existingPlayer.id = socket.id;
            existingPlayer.disconnected = false;
        } else {
            room.players.push({
                id: socket.id,
                name: name,
                coins: 240,
                bet: -1,
                dead: false,
                color: `hsl(${Math.random() * 360}, 70%, 50%)`
            });
        }

        io.to(roomId).emit('update_room', { 
            players: room.players.map(p => ({...p, bet: p.bet > -1})), // Hide bet amount
            host: room.host,
            roomId: roomId
        });
        
        // If reconnecting mid-game, send current state
        if (room.gameState !== 'LOBBY') {
             socket.emit('game_started', { maxRounds: room.maxRounds });
             socket.emit('round_start', { 
                 round: room.round + 1, 
                 safeVal: room.currentSafe 
             });
        }
    }

    // 3. Start Game
    socket.on('start_game', (roomId) => {
        const room = rooms[roomId];
        if (!room || room.host !== socket.id) return;

        // Generate Scenarios (Server Side Only - Anti Cheat)
        const playerCount = room.players.length;
        const maxPool = playerCount * 240;
        const percentages = [0.05, 0.07, 0.10, 0.10, 0.15, 0.20];
        
        room.scenarios = [];
        for (let i = 0; i < 6; i++) {
            let safeVal = Math.floor(maxPool * percentages[i]);
            let discount = (Math.random() * 0.2); 
            let trueVal = Math.floor(safeVal * (1 - discount));
            if (trueVal < 1) trueVal = 1;
            room.scenarios.push({ safe: safeVal, trueVal: trueVal });
        }

        room.gameState = 'BETTING';
        room.round = 0;
        
        io.to(roomId).emit('game_started', { maxRounds: room.maxRounds });
        startRound(roomId);
    });

    function startRound(roomId) {
        const room = rooms[roomId];
        room.currentSafe = room.scenarios[room.round].safe;
        room.currentTrue = room.scenarios[room.round].trueVal;
        
        // Reset Bets
        room.players.forEach(p => p.bet = -1);
        
        io.to(roomId).emit('round_start', { 
            round: room.round + 1, 
            safeVal: room.currentSafe 
        });
        
        io.to(roomId).emit('update_room', { 
            players: room.players.map(p => ({...p, bet: p.bet > -1})),
            host: room.host,
            roomId: roomId
        });
    }

    // 4. Submit Bet
    socket.on('submit_bet', ({ roomId, amount }) => {
        const room = rooms[roomId];
        if (!room) return;
        
        const player = room.players.find(p => p.id === socket.id);
        if (!player || player.dead) return;

        if (amount > player.coins) amount = player.coins;
        if (amount < 0) amount = 0;

        player.bet = amount;

        // Notify others that this player is ready (Hide amount)
        io.to(roomId).emit('update_room', { 
            players: room.players.map(p => ({...p, bet: p.bet > -1})),
            host: room.host,
            roomId: roomId
        });

        // Check if all ready
        const livingPlayers = room.players.filter(p => !p.dead && !p.disconnected);
        const allBet = livingPlayers.every(p => p.bet !== -1);
        
        if (allBet) {
            // Auto reveal if everyone is ready
            setTimeout(() => revealResult(roomId), 1000);
        }
    });

    function revealResult(roomId) {
        const room = rooms[roomId];
        const trueVal = room.currentTrue;
        const totalBet = room.players.reduce((sum, p) => sum + (p.bet > -1 ? p.bet : 0), 0);
        const passed = totalBet >= trueVal;

        // Process Coins
        room.players.forEach(p => {
            if (p.bet > 0) p.coins -= p.bet; // Pay the cost
            if (!passed && p.bet > 0) {
                // If failed, coins are lost already. 
                // Check death condition if balance <= 0
            }
            if (p.coins <= 0) p.dead = true;
        });

        // Log History
        room.roundLogs.push({
            round: room.round + 1,
            safe: room.currentSafe,
            trueVal: trueVal,
            total: totalBet,
            result: passed ? 'PASS' : 'FAIL',
            bets: room.players.map(p => ({ name: p.name, bet: p.bet, dead: p.dead }))
        });

        io.to(roomId).emit('show_result', {
            trueVal: trueVal,
            totalBet: totalBet,
            passed: passed,
            players: room.players // Send full data (coins) now
        });

        // Determine Next Step
        if (passed) {
            room.round++;
            if (room.round >= room.maxRounds) {
                endGame(roomId);
            } else {
                room.gameState = 'WAITING_NEXT';
            }
        } else {
            // Fail: Replay same round
            room.gameState = 'WAITING_NEXT';
        }

        // Check Game Over (All Dead)
        const alive = room.players.filter(p => !p.dead).length;
        if (alive === 0) {
            endGame(roomId);
        }
    }

    socket.on('next_round_confirm', (roomId) => {
        const room = rooms[roomId];
        if (room && room.host === socket.id && room.gameState === 'WAITING_NEXT') {
             startRound(roomId);
        }
    });

    function endGame(roomId) {
        const room = rooms[roomId];
        room.gameState = 'END';
        io.to(roomId).emit('game_over', {
            players: room.players,
            logs: room.roundLogs
        });
    }

    socket.on('disconnect', () => {
        console.log('Disconnect:', socket.id);
        // Find room and mark disconnected
        for (const roomId in rooms) {
            const room = rooms[roomId];
            const player = room.players.find(p => p.id === socket.id);
            if (player) {
                player.disconnected = true;
                io.to(roomId).emit('update_room', { 
                     players: room.players.map(p => ({...p, bet: p.bet > -1})),
                     host: room.host,
                     roomId: roomId
                });
            }
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
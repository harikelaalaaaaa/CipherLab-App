const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 5e7 });

app.use(express.static(__dirname));

const DB_FILE = 'database.json';
let db = { 
    adminPass: 'Rishi@12345',
    publicRooms: {}, 
    stats: { online: 0, totalVisits: 0, hacks: 0, totalMessages: 0 } 
};

// Load Database
if (fs.existsSync(DB_FILE)) {
    try { 
        const loadedDb = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); 
        db = { ...db, ...loadedDb };
    } catch (e) { console.log("DB Load Error"); }
}

for(let id in db.publicRooms) {
    if(!db.publicRooms[id].members) db.publicRooms[id].members = []; 
    if(typeof db.publicRooms[id].users !== 'object') db.publicRooms[id].users = {}; 
}

function saveDB() { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); }

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

io.on('connection', (socket) => {
    db.stats.totalVisits++; saveDB();
    io.emit('updateStats', db.stats);

    socket.on('registerUser', (userId) => {
        socket.userId = userId;
        for(let roomId in db.publicRooms) {
            if(db.publicRooms[roomId].members && db.publicRooms[roomId].members.includes(userId)) {
                socket.join(roomId); 
            }
        }
    });

    // --- SUPER ADMIN & SPY TOOLS ---
    socket.on('adminLogin', (pass) => {
        if(pass === db.adminPass) {
            socket.emit('adminSuccess');
            socket.emit('updateAdminRooms', db.publicRooms);
            socket.emit('updateGraph', db.stats);
        } else {
            db.stats.hacks++; saveDB(); socket.emit('loginError', 'Invalid Admin Password!');
        }
    });

    function getPublicFormattedRooms() {
        let safeRooms = JSON.parse(JSON.stringify(db.publicRooms));
        for(let id in safeRooms) {
            safeRooms[id].users = Object.keys(safeRooms[id].users).length; 
            delete safeRooms[id].messages; 
        }
        return safeRooms;
    }

    socket.on('changeAdminPassword', (newPass) => {
        db.adminPass = newPass; saveDB();
        socket.emit('systemAlert', 'Admin Password Changed Successfully!');
    });

    socket.on('globalBroadcast', (msg) => { io.emit('systemAlert', msg); });

    socket.on('deleteRoomByAdmin', (roomId) => {
        if(db.publicRooms[roomId]) {
            io.to(roomId).emit('roomDeletedByAdmin'); 
            delete db.publicRooms[roomId]; saveDB();
            io.emit('roomListUpdate', getPublicFormattedRooms());
            socket.emit('updateAdminRooms', db.publicRooms);
        }
    });

    // SPY MODE: Spectate Room
    socket.on('spectateRoom', (roomId) => {
        if(db.publicRooms[roomId]) {
            socket.join(roomId); socket.isGhost = true; socket.activeRoomId = roomId;
            socket.emit('ghostJoinSuccess', { 
                roomId, roomName: db.publicRooms[roomId].name, 
                chatHistory: db.publicRooms[roomId].messages || [],
                users: db.publicRooms[roomId].users
            });
        }
    });

    socket.on('requestRoomList', () => { socket.emit('roomListUpdate', getPublicFormattedRooms()); });

    socket.on('createRoom', (data) => {
        const roomId = 'RM-' + Math.floor(1000 + Math.random() * 9000);
        db.publicRooms[roomId] = { 
            id: roomId, name: data.name, icon: data.icon, password: data.password, 
            creatorId: socket.id, users: {}, members: [socket.userId], messages: [], vault: [], createdAt: Date.now()
        };
        db.publicRooms[roomId].users[socket.id] = data.device; 
        saveDB();
        socket.join(roomId); socket.activeRoomId = roomId;
        db.stats.online++; io.emit('updateStats', db.stats);
        
        socket.emit('joinSuccess', { roomId, roomName: data.name, isAdmin: true, roomPass: data.password, chatHistory: [], membersCount: 1 });
        io.emit('roomListUpdate', getPublicFormattedRooms());
        socket.emit('updateAdminRooms', db.publicRooms);
    });

    socket.on('joinCustomRoom', (data) => {
        const room = db.publicRooms[data.roomId];
        if(room) {
            if(room.password && room.password !== data.password && !data.isAutoRejoin) {
                socket.emit('loginError', 'Incorrect Room Password!'); return;
            }
            if(!room.members.includes(socket.userId)) room.members.push(socket.userId);
            
            room.users[socket.id] = data.device; saveDB();
            socket.join(data.roomId); socket.activeRoomId = data.roomId;
            db.stats.online++; io.emit('updateStats', db.stats);
            
            const now = Date.now();
            room.messages = (room.messages || []).filter(m => (now - m.timestamp) < SEVEN_DAYS_MS);
            
            socket.emit('joinSuccess', { 
                roomId: data.roomId, roomName: room.name, 
                isAdmin: (room.creatorId === socket.id), chatHistory: room.messages, membersCount: room.members.length
            });
            io.emit('roomListUpdate', getPublicFormattedRooms());
            socket.emit('updateAdminRooms', db.publicRooms);
        } else {
            socket.emit('loginError', 'Room no longer exists!');
        }
    });

    socket.on('leaveRoomView', () => {
        if(socket.activeRoomId && db.publicRooms[socket.activeRoomId]) {
            delete db.publicRooms[socket.activeRoomId].users[socket.id]; saveDB();
            io.emit('roomListUpdate', getPublicFormattedRooms());
            socket.activeRoomId = null;
        }
    });

    socket.on('leavePermanent', (roomId) => {
        const room = db.publicRooms[roomId];
        if(room && socket.userId) {
            room.members = room.members.filter(id => id !== socket.userId);
            delete room.users[socket.id];
            saveDB(); socket.leave(roomId); socket.activeRoomId = null;
            io.emit('roomListUpdate', getPublicFormattedRooms());
        }
    });

    // --- CHAT & MEDIA ---
    socket.on('sendMessage', (data) => { 
        const room = db.publicRooms[data.room];
        db.stats.totalMessages++; 
        if(room) {
            data.readBy = []; 
            if(!room.messages) room.messages = [];
            room.messages = room.messages.filter(m => (Date.now() - m.timestamp) < SEVEN_DAYS_MS);
            room.messages.push(data); 
            saveDB();
            // io.to() broadcasts to everyone including background sockets
            io.to(data.room).emit('receiveMessage', data); 
        }
        io.emit('updateGraph', db.stats);
    });

    socket.on('clearChatRequest', (roomId) => { 
        if(db.publicRooms[roomId]) { db.publicRooms[roomId].messages = []; saveDB(); io.to(roomId).emit('chatCleared'); }
    });

    socket.on('messageRead', (data) => { 
        const room = db.publicRooms[data.room];
        if(room && room.messages) {
            const msg = room.messages.find(m => m.msgId === data.msgId);
            if(msg) {
                if(!msg.readBy) msg.readBy = [];
                if(!msg.readBy.includes(data.userId)) { msg.readBy.push(data.userId); saveDB(); }
                io.to(data.room).emit('updateReadStatus', { msgId: data.msgId, views: msg.readBy.length });
            }
        }
    });

    socket.on('disconnect', () => {
        if(socket.activeRoomId && db.publicRooms[socket.activeRoomId]) {
            delete db.publicRooms[socket.activeRoomId].users[socket.id]; saveDB();
            io.emit('roomListUpdate', getPublicFormattedRooms());
        }
        if(db.stats.online > 0) db.stats.online--;
    });
});

server.listen(1880, () => {
    console.log('🔥 CipherLab V9.0 (Double Message Bug Fixed + WhatsApp Support) Running!');
});


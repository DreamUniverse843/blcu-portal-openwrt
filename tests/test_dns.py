import unittest
from unittest.mock import AsyncMock, patch
from files import blcu_dns as dns

Q = bytes.fromhex('123401000001000000000000076578616d706c6503636f6d0000010001')
Q6 = Q[:-4] + bytes.fromhex('001c0001')
V6 = bytes.fromhex('123481800001000100000000') + Q6[12:] + bytes.fromhex(
    'c00c001c00010000003c001020010db9000000000000000000000001')


class DNSPolicy(unittest.IsolatedAsyncioTestCase):
    async def query(self, q, answers):
        with patch.object(dns, 'exchange', AsyncMock(side_effect=answers)):
            return await dns.resolve(q, ['::1'], ('127.0.0.1', 7874))

    async def test_dual(self):
        self.assertEqual(await self.query(Q, [V6]), dns.empty(Q))
        self.assertEqual(await self.query(Q6, [V6]), V6)

    async def test_ipv4_only(self):
        self.assertEqual(await self.query(Q, [dns.empty(Q6), b'original']), b'original')

    async def test_timeout(self):
        self.assertEqual(await self.query(Q, [TimeoutError(), b'original']), b'original')

    async def test_https_hints(self):
        https = Q[:-4] + bytes.fromhex('00410001')
        self.assertEqual(await self.query(https, [V6]), dns.empty(https))
